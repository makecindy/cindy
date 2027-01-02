import { supportsAccountModels } from './accountModels.js';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { needsAccountRecovery, type TaskAccountBindingOptions } from '../model-groups/taskAccountRestore.js';
import { PluginEngineAccountModelUnavailableError } from './accountSelectionFailure.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';

import {
  ACP_ACTION_REQUIRED_REASON,
  pluginPoolUnavailableMessage,
  type PluginPoolRejection,
} from '@cindy/maker-shared/error-redaction';
import {
  hasResolvedPluginWindowModels,
  labelHasModelScope,
  pluginWindowScopeAppliesToModel,
  scopedLabelAppliesToModel,
} from '@cindy/maker-shared/mixed-balance';
import { claudeModelFamily } from '@cindy/maker-shared/subscription-usage';
import type { GoogleCapacityPlan } from '@cindy/maker-shared/subscription-capacity';
import {
  GHOST_HARNESS_MODELS_MAX,
  parseGhostHarnessUsage,
  routableHarnessUsage,
  type GhostHarnessAccountMethod,
  type GhostHarnessAccountStatus,
  type GhostHarnessUsage,
} from '@cindy/plugin-protocol';

import { createIpcError } from '../../shared/ipc-errors.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  clearPluginEngineAccountCapacity,
  observePluginEngineCapacityQuota,
  readPluginEngineCapacityEstimates,
  reconcilePluginCapacityPlan,
} from '../usage/subscriptionCapacityQuota.js';
import {
  ADAPTIVE_QUOTA_TIERS,
  nextExponentialBackoffMs,
  shouldRefreshAdaptiveQuota,
} from '../usage/adaptiveQuotaRefresh.js';
import {
  canReadPersistedUsageSnapshots,
  readPersistedUsageSnapshot,
  usagePersistenceKey,
  writePersistedUsageSnapshot,
} from '../usage/usageSnapshotPersistenceCore.js';
import {
  cancelPluginHarnessAccountLogin,
  getPluginHarnessRegistry,
  invalidatePluginHarnessUsage,
  loginPluginHarnessAccount,
  readPluginHarnessAccountStatus,
  readPluginHarnessUsage,
  readPublishedPluginHarness,
  type PluginHarness,
} from '../cindy-brain/pluginHarnesses.js';
import { readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';
import { readTurnUsageResetAt } from '../goal-host/usageLimit.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import {
  forgetPluginAccountModels,
  getCachedPluginHarnessModels,
  hasCachedPluginAccountModels,
  rememberPluginHarnessModels,
  type CachedPluginEngineModel,
} from '../maker-host/pluginEngineModelCache.js';
import { AccountServiceUnreachableError, PluginAccountLoginError } from '../subscription-accounts/accountServiceError.js';
import { readAccountBeforeSend } from '../subscription-accounts/remotePreflight.js';
import type { RemoteSubscriptionInvoke } from '../subscription-accounts/runtime.js';
import {
  coolingScope,
  currentCooling,
  PROVIDER_GROUP_COOLING_SCOPE_CAP,
  PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
} from '../provider-group/cooling.js';
import {
  clearPluginEngineAccountCooling,
  readPluginEngineAccountCooling,
  writePluginEngineAccountCooling,
} from '../provider-group/coolingStore.js';
import { decideProviderGroupFailure, providerGroupFailureSignals } from '../provider-group/failurePolicy.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_LOCAL_PROVISIONAL_MS } from '../provider-group/router.js';
import {
  applyRouteWeightStep,
  pickRouteMember,
  routeMembersFull,
  type RouteWeightStep,
  type SchedulableMember,
} from '../provider-group/scheduler.js';
import { PROVIDER_GROUP_USAGE_MAX_AGE_MS, quotaWindowsScheduleState } from '../provider-group/usage.js';
import { poolReserveHoldError, type PoolReserveHold } from '../subscription-accounts/poolSchedulingCore.js';
import {
  concurrencyLimitPatch,
  effectiveConcurrencyLimit,
} from '../../shared/providerGroup.js';
import { DEFAULT_ROUTE_STRATEGY, type RouteStrategy } from '../../shared/routeStrategy.js';
import {
  MAX_SUBSCRIPTION_ACCOUNTS,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  isPluginEngineProviderIdShape,
  isSwitchableAccountIdentity,
  parsePluginEngineSessionAccountView,
  type PluginEngineSessionAccountView,
  type SubscriptionAccountCommand,
  type SubscriptionAccountView,
  type SubscriptionPoolView,
} from '../../shared/subscriptionAccounts.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../shared/pluginEngines.js';
import { isOrganizationPluginNamespace, parsePluginStoragePart } from '../../shared/pluginIdentity.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import {
  newPluginEngineProviderSuffix,
  parsePluginEngineProviderId,
  pluginEngineProviderId,
  type PluginEngineProviderRef,
} from './ids.js';
import {
  ensurePluginEngineAccountDir,
  newPluginEngineAccountId,
  pluginEngineAccountDir,
} from './paths.js';
import {
  DEFAULT_PLUGIN_ENGINE_ACCOUNT,
  deletePluginEngineBindings,
  effectivePluginEnginePool,
  hasPluginEngineAccountBinding,
  listPluginEngineVerifiedModels,
  readPluginEngineBinding,
  readPluginEnginePool,
  updatePluginEngineBindingVerifiedModel,
  updatePluginEnginePool,
  writePluginEngineBindings,
  type PluginEngineAccountConfig,
  type PluginEngineBinding,
  type PluginEnginePoolConfig,
} from './store.js';

const log = desktopMakerLogger.child('plugin-engine-accounts');

export const PLUGIN_ENGINE_ACCOUNTS_FULL_ERROR =
  '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit';
const STATUS_FRESH_MS = 60_000;
const PASSIVE_STATUS_FRESH_MS = 10 * 60_000;
const STATUS_FAILURE_FRESH_MS = 5_000;
const USAGE_FRESH_MS = 60_000;
const SELECTION_READ_BUDGET_MS = 2_000;

const USAGE_RECOVERY_CLEAR_COOLING_MIN_PERCENT = 5;

interface QuotaLogin {
  identity: string;
  recent?: { models: readonly string[]; at: number };
}

interface QuotaDispatch {
  login: QuotaLogin | undefined;
  model: string;
}

interface StatusSnapshot {
  catalogKey?: string;
  status: GhostHarnessAccountStatus | null;
  failed: boolean;
  lastKnownSignedOut?: boolean;
  confirmedPlan?: { email: string; plan: string };
  capacityPlan?: GoogleCapacityPlan;
  quotaLogin?: QuotaLogin;
  refreshedActivitySeq?: number;
  backgroundFailures?: number;
  backoffMs?: number;
  backoffUntil?: number;
  at: number;
  requestedAt: number;
}

interface LoginState {
  engineKey: string;
  accountId: string;
  dir: string | undefined;
  created: boolean;
  cancelled?: boolean;
  started?: boolean;
}

const QUOTA_FOCUS_MAX_AGE_MS = 7 * 86_400_000;
const MAX_FAILED_RESUME_MODELS_PER_ACCOUNT = 256;

interface PluginUsageEntry {
  usage: GhostHarnessUsage | null;
  at: number;
  timedOut?: boolean;
  failed?: boolean;
  hydrated?: boolean;
  lastQuota?: { usage: GhostHarnessUsage; at: number };
}

interface LiveSessionModelSupport {
  engineKey: string;
  accountId: string;
  modelCatalog: { key?: string; pending?: unknown[] } | undefined;
  sessionId?: string;
  nativeSessionId?: string;
  supportsModel(model: string): boolean;
  supportedModels?: readonly string[];
}

export interface PluginEngineSessionLookup {
  sessionId?: string;
  nativeSessionId?: string;
}

interface RuntimeState {
  owner: string;
  status: Map<string, StatusSnapshot>;
  statusActivitySeq: Map<string, number>;
  modelCatalogs: Map<string, { key?: string; pending?: unknown[] }>;
  liveModelSupport: Map<string, LiveSessionModelSupport>;
  failedResumeModels: Map<string, Set<string>>;
  statusFlights: Map<string, Promise<StatusSnapshot>>;
  usage: Map<string, PluginUsageEntry>;
  usageGeneration: Map<string, number>;
  usageSkipHydration: Set<string>;
  usageHydrationPending: Map<string, number>;
  usageInvalidationWaiters: Map<string, Set<() => void>>;
  usageFlights: Map<string, {
    complete: Promise<GhostHarnessUsage | null>;
    firstReading: Promise<GhostHarnessUsage | null>;
    preview?: GhostHarnessUsage;
    failed?: boolean;
  }>;
  running: Map<string, Map<string, QuotaDispatch | undefined>>;
  pendingStarts: Map<string, { accountId: string; token: string; until: number }>;
  lastPicked: Map<string, string>;
  weightCounters: Map<string, Map<string, number>>;
  cooling: Map<string, Record<string, number>>;
  coolingLoadedAt: number;
  coolingRecordedAt: Map<string, Record<string, number>>;
  logins: Map<string, LoginState>;
}

let runtime: RuntimeState | null = null;
const listeners = new Set<(providerId: string, change?: 'usage' | 'load') => void>();
const quotaModelListeners = new Set<() => void>();

export function onLocalPluginAccountQuotaModelsChanged(listener: () => void): () => void {
  quotaModelListeners.add(listener);
  return () => { quotaModelListeners.delete(listener); };
}

function quotaModelsChanged(): void {
  for (const listener of quotaModelListeners) {
    try { listener(); } catch { }
  }
}


function currentRuntime(): RuntimeState {
  const owner = activeOwnerScopeKey();
  if (runtime?.owner !== owner) {
    runtime = {
      owner,
      status: new Map(),
      statusActivitySeq: new Map(),
      modelCatalogs: new Map(),
      liveModelSupport: new Map(),
      failedResumeModels: new Map(),
      statusFlights: new Map(),
      usage: new Map(),
      usageGeneration: new Map(),
      usageSkipHydration: new Set(),
      usageHydrationPending: new Map(),
      usageInvalidationWaiters: new Map(),
      usageFlights: new Map(),
      running: new Map(),
      pendingStarts: new Map(),
      lastPicked: new Map(),
      weightCounters: new Map(),
      cooling: new Map(),
      coolingLoadedAt: Date.now(),
      coolingRecordedAt: new Map(),
      logins: new Map(),
    };
    try {
      for (const [engineKey, members] of Object.entries(readPluginEngineAccountCooling())) {
        for (const [accountId, value] of Object.entries(members)) {
          const scopes = currentCooling(value, Date.now());
          if (Object.keys(scopes).length) runtime.cooling.set(accountKey(engineKey, accountId), scopes);
        }
      }
    } catch (error) {
      log.warn('plugin engine accounts: reading cooldowns failed', { error: error instanceof Error ? error.name : typeof error });
    }
  }
  return runtime;
}

function assertOwner(state: RuntimeState): void {
  if (state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription accounts changed');
}

const accountKey = (engineKey: string, accountId: string) => `${engineKey}|${accountId}`;

export function onPluginEngineAccountsChanged(listener: (providerId: string, change?: 'usage' | 'load') => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function changed(engineKey: string, change?: 'usage' | 'load'): void {
  const pool = readPluginEnginePool(engineKey);
  const providerIds = [pluginEngineProviderId(engineKey),
    ...Object.keys(pool?.providers ?? {}).map(suffix => pluginEngineProviderId(engineKey, suffix))];
  for (const listener of listeners) {
    for (const providerId of providerIds) {
      try {
        listener(providerId, change);
      } catch {
      }
    }
  }
}

function liveEngine(engineKey: string): PluginHarness | undefined {
  return getPluginHarnessRegistry().list().find(harness => harness.key === engineKey);
}

export function pluginEngineHasAccountPool(engineKey: string): boolean {
  return !!liveEngine(engineKey)?.accounts?.methods.length;
}

export function pluginEnginePublishesModel(engineKey: string, model: string | undefined): boolean {
  const id = concretePluginQuotaModel(model);
  return !!id && (!!liveEngine(engineKey)?.models?.some(entry => entry.id === id)
    || pluginAccountModelSource(engineKey, id) === 'reported');
}

export function anyPluginEngineAccountPool(): boolean {
  return getPluginHarnessRegistry().list().some(harness => !!harness.accounts?.methods.length);
}

function providerAccounts(pool: PluginEnginePoolConfig, suffix: string | null): PluginEngineAccountConfig[] {
  return pool.accounts.filter(account => (pool.placement?.[account.id] ?? null) === suffix);
}

function providerStrategy(pool: PluginEnginePoolConfig, suffix: string | null): RouteStrategy {
  return suffix === null ? pool.strategy : pool.providers?.[suffix]?.strategy ?? DEFAULT_ROUTE_STRATEGY;
}

function accountSuffix(pool: PluginEnginePoolConfig, accountId: string): string | null {
  return pool.placement?.[accountId] ?? null;
}

export function listPluginEngineSeparateProviders(engineKey: string): Array<{ suffix: string; identity?: string }> {
  const pool = readPluginEnginePool(engineKey);
  if (!pool?.providers) return [];
  return Object.keys(pool.providers).flatMap((suffix) => {
    const first = providerAccounts(pool, suffix)[0];
    if (!first) return [];
    const identity = displayIdentity(runtime?.status.get(accountKey(engineKey, first.id))?.status) ?? first.lastConfirmedIdentity;
    return [{ suffix, ...(identity ? { identity } : {}) }];
  });
}

export function resolvePluginEngineProvider(providerId: string | null | undefined): PluginEngineProviderRef | null {
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref) return null;
  if (ref.suffix === null) return ref;
  return readPluginEnginePool(ref.engineKey)?.providers?.[ref.suffix] ? ref : null;
}

export interface LocalPluginEngineAccountSource {
  id: string;
  label: string;
  accountKey?: string;
  paused: boolean;
  usable: boolean;
  admissible?: boolean;
  running: number;
  supportedModelIds?: ReadonlySet<string>;
  declaredModelIds?: ReadonlySet<string>;
  continuingModelIds?: ReadonlySet<string>;
  inheritsEngineModels?: true;
  needsModelRefresh?: true;
  coolingScopes?: Record<string, number>;
  usage?: GhostHarnessUsage | null;
}

export function listPluginEnginePoolSources(
  providerId: string,
  model?: string,
  options?: { session?: PluginEngineSessionLookup },
): LocalPluginEngineAccountSource[] | null {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return null;
  const state = currentRuntime();
  const pool = effectivePluginEnginePool(ref.engineKey);
  const raw = providerAccounts(pool, ref.suffix);
  if (raw.length === 0) return [];
  const now = Date.now();
  const harness = liveEngine(ref.engineKey);
  const declaredModelIds = harness && supportsAccountModels(harness) ? new Set(harness.models?.map(item => item.id)) : undefined;
  const requireReport = pluginAccountModelSource(ref.engineKey, model) === 'reported';
  const session = options?.session;
  const hasLegacyModels = ref.suffix === null && pool.accounts.length === 1 && pool.accounts[0]?.id === 'default'
    && getCachedPluginHarnessModels(ref.engineKey).length > 0;
  return raw.map((account) => {
    const key = accountKey(ref.engineKey, account.id);
    const snapshot = state.status.get(key);
    const label = displayIdentity(snapshot?.status)?.trim() || account.lastConfirmedIdentity?.trim() || '';
    const fingerprint = snapshot?.status?.state === 'signed-in' && snapshot.status.fingerprint
      ? snapshot.status.fingerprint
      : undefined;
    const fresh = isStatusFresh(snapshot, now);
    const report = fresh && snapshot?.status?.state === 'signed-in' ? snapshot.status : undefined;
    const models = reportedModelSet(report);
    const context: SessionModelContext = { engineKey: ref.engineKey, pool, account };
    const loggingIn = [...state.logins.values()].some((login) => login.engineKey === ref.engineKey && login.accountId === account.id);
    const catalogReport = report
      ?? (!account.paused && !loggingIn && canReusePassiveStatus(snapshot, account, now) ? snapshot?.status ?? undefined : undefined);
    const catalogSupported = reportedModelSet(catalogReport);
    const catalogSessionModels = catalogReport
      ? sessionModels(snapshot, context).filter(entry => !catalogSupported || catalogSupported.has(entry.id))
      : [];
    const inherited = !models && declaredModelIds && catalogSessionModels.length > 0
      ? new Set([...declaredModelIds, ...catalogSessionModels.map(entry => entry.id)]) : declaredModelIds;
    const continuingEvidence = declaredModelIds && snapshot?.status?.models === undefined
      && !account.paused && !loggingIn && snapshot && !snapshot.failed
      && signedInFor(snapshot, account) && !needsVerification(snapshot) && snapshot.catalogKey
      ? accountContinuingModelIds(state, ref.engineKey, account.id, snapshot, declaredModelIds)
      : undefined;
    const continuingModelIds = catalogReport ? continuingEvidence : undefined;
    const hasCachedSessionModels = Boolean(
      state.modelCatalogs.get(key)?.pending
      || hasCachedPluginAccountModels(key)
      || hasLegacyModels,
    );
    const needsModelRefresh = Boolean(
      !fresh && !loggingIn && harness?.availability.state === 'available'
      && (hasCachedSessionModels || continuingEvidence || (declaredModelIds && snapshot?.status?.models !== undefined)),
    );
    const admissible = !account.paused && !loggingIn && admissibleFor(snapshot, account)
      && accountOffersModelForSession(
        state, ref.engineKey, pool, account, snapshot, model, requireReport, now,
        { session, verifySessionOwnership: true },
      );
    const scopes = currentCooling(state.cooling.get(key), now);
    const coolingScopes = Object.keys(scopes).length > 0 ? scopes : undefined;
    const usage = state.usage.get(key)?.usage ?? null;
    return {
      id: account.id,
      label,
      ...(fingerprint ? { accountKey: fingerprint } : {}),
      paused: account.paused,
      usable: admissible && (model === undefined || !accountBlocked(state, ref.engineKey, account, model, undefined, false, session, true)),
      admissible,
      running: state.running.get(key)?.size ?? 0,
      ...(models ? { supportedModelIds: models } : {}),
      ...(!models && inherited ? { declaredModelIds: inherited } : {}),
      ...(continuingModelIds ? { continuingModelIds } : {}),
      ...(report && report.models === undefined ? { inheritsEngineModels: true as const } : {}),
      ...(needsModelRefresh ? { needsModelRefresh: true as const } : {}),
      ...(coolingScopes ? { coolingScopes } : {}),
      ...(usage ? { usage } : {}),
    };
  });
}

function accountContinuingModelIds(
  state: RuntimeState,
  engineKey: string,
  accountId: string,
  snapshot: StatusSnapshot,
  declaredModelIds: ReadonlySet<string>,
): Set<string> | undefined {
  const key = accountKey(engineKey, accountId);
  const currentCatalog = state.modelCatalogs.get(key);
  const models = new Set<string>();
  const add = (modelId: string) => {
    if (!declaredModelIds.has(modelId)) models.add(modelId);
  };
  for (const entry of state.liveModelSupport.values()) {
    if (entry.engineKey !== engineKey || entry.accountId !== accountId) continue;
    if (!sameModelCatalog(currentCatalog, entry.modelCatalog, snapshot)) continue;
    for (const modelId of entry.supportedModels ?? []) {
      add(modelId);
    }
  }
  if (snapshot.catalogKey) {
    for (const modelId of listPluginEngineVerifiedModels(engineKey, accountId, snapshot.catalogKey)) {
      add(modelId);
    }
  }
  return models.size > 0 ? models : undefined;
}

function isStatusFresh(snapshot: StatusSnapshot | undefined, now: number): boolean {
  return !!snapshot && now - snapshot.at < (snapshot.failed ? STATUS_FAILURE_FRESH_MS : STATUS_FRESH_MS);
}

function recordStatusActivity(state: RuntimeState, key: string): void {
  state.statusActivitySeq.set(key, (state.statusActivitySeq.get(key) ?? 0) + 1);
}

function isBackgroundStatusFresh(
  state: RuntimeState,
  key: string,
  snapshot: StatusSnapshot | undefined,
  now: number,
): boolean {
  if (!snapshot) return false;
  if (snapshot.failed) {
    if (!snapshot.backoffUntil) {
      return now >= snapshot.at && now - snapshot.at < STATUS_FAILURE_FRESH_MS;
    }
    if (snapshot.at > now + 60_000) return false;
    return now < snapshot.backoffUntil;
  }
  const isRunning = (state.running.get(key)?.size ?? 0) > 0;
  const hasActivitySinceRefresh = isRunning
    || (state.statusActivitySeq.get(key) ?? 0) > (snapshot.refreshedActivitySeq ?? 0);
  return !shouldRefreshAdaptiveQuota({
    now,
    lastRefreshAt: snapshot.at,
    hasActivitySinceRefresh,
    timing: ADAPTIVE_QUOTA_TIERS.pluginHarness,
  });
}

function canReusePassiveStatus(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig, now: number) {
  return !!snapshot && !snapshot.failed && signedInFor(snapshot, account) && !needsVerification(snapshot)
    && now - snapshot.at < PASSIVE_STATUS_FRESH_MS;
}

export function readPluginEnginePoolModels(
  providerId: string,
  pending?: Promise<unknown>[],
  options?: { allowStale?: boolean; passive?: boolean; cachedOnly?: boolean },
): CachedPluginEngineModel[] {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || ref.hostProviderId || isAppSessionBoundaryPending()) return [];
  const pool = effectivePluginEnginePool(ref.engineKey);
  const state = currentRuntime();
  const now = Date.now();
  const models = new Map<string, CachedPluginEngineModel>();
  const legacy = ref.suffix === null && pool.accounts.length === 1 && pool.accounts[0]?.id === 'default'
    ? getCachedPluginHarnessModels(ref.engineKey) : [];
  for (const account of providerAccounts(pool, ref.suffix)) {
    if (account.paused || hasActiveLogin(state, ref.engineKey, account.id)) continue;
    const key = accountKey(ref.engineKey, account.id);
    const snapshot = state.status.get(key);
    const catalog = state.modelCatalogs.get(key);
    const background = Boolean(options?.allowStale && !pending);
    const passive = !background && Boolean(options?.passive);
    const reusePassive = passive && !state.statusFlights.has(key) && canReusePassiveStatus(snapshot, account, now);
    const statusFresh = background
      ? isBackgroundStatusFresh(state, key, snapshot, now)
      : reusePassive || isStatusFresh(snapshot, now);
    if (!snapshot || !statusFresh) {
      if (!options?.cachedOnly && (legacy.length || catalog?.pending || hasCachedPluginAccountModels(key)) && liveEngine(ref.engineKey)?.availability.state === 'available') {
        const refresh = state.statusFlights.get(key)
          ?? readStatus(state, ref, account.id, false, background ? 'background' : passive ? 'passive' : 'foreground');
        if (pending) pending.push(refresh);
        else void refresh.catch(() => undefined);
      }
      if (!snapshot && !account.reloginIdentity && legacy.length) return legacy;
      if (!snapshot || pending || !options?.allowStale) continue;
    }
    if (!admissibleFor(snapshot, account) || snapshot.lastKnownSignedOut) continue;
    const supported = reportedModelSet(snapshot.status);
    const cached = sessionModels(snapshot);
    for (const model of cached.length ? cached : legacy) {
      if (supported && !supported.has(model.id)) continue;
      if (!models.has(model.id)) models.set(model.id, model);
      if (models.size === GHOST_HARNESS_MODELS_MAX) return [...models.values()];
    }
  }
  return [...models.values()];
}

function isUsageFresh(cached: { usage: GhostHarnessUsage | null; at: number } | undefined, now: number): boolean {
  return !!cached && now - cached.at < USAGE_FRESH_MS;
}

export async function warmPluginEnginePoolAccounts(
  providerId: string,
  options?: { statusOnly?: boolean; background?: boolean },
): Promise<void> {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return;
  const state = currentRuntime();
  if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
  const pool = effectivePluginEnginePool(ref.engineKey);
  const now = Date.now();
  const reportsUsage = !options?.statusOnly && Boolean(liveEngine(ref.engineKey)?.reportsUsage);
  const background = options?.background === true;
  const reads = providerAccounts(pool, ref.suffix)
    .filter((account) => {
      if (account.paused) return false;
      if ([...state.logins.values()].some((login) => login.engineKey === ref.engineKey && login.accountId === account.id)) {
        return false;
      }
      const key = accountKey(ref.engineKey, account.id);
      const snapshot = state.status.get(key);
      const statusStale = background
        ? !isBackgroundStatusFresh(state, key, snapshot, now)
        : !isStatusFresh(snapshot, now);
      const usageStale = reportsUsage && !(background && blocksUsageFor(snapshot, ref.engineKey, account.id)) && !isUsageFresh(state.usage.get(key), now);
      return statusStale || usageStale;
    })
    .map((account) => (options?.statusOnly
      ? readStatus(state, ref, account.id, false, background ? 'background' : 'passive')
      : readAccountStatusAndUsage(state, ref, account.id, background ? { statusCadence: 'background' } : undefined)).catch(() => undefined));
  if (reads.length === 0) return;
  await Promise.all(reads);
}

export interface LocalPluginEngineCandidateProbeOptions {
  mode?: 'cached' | 'budget' | 'wait';
  session?: PluginEngineSessionLookup;
}

export interface LocalPluginEngineCandidateProbeResult {
  available: boolean;
  pending: boolean;
  wait?: () => Promise<boolean>;
}

export async function probeLocalPluginEngineCandidateAvailable(
  providerId: string,
  model?: string,
  accountId?: string,
  options?: LocalPluginEngineCandidateProbeOptions,
): Promise<LocalPluginEngineCandidateProbeResult> {
  const parsed = parsePluginEngineProviderId(providerId);
  if (!parsed) return { available: true, pending: false };
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return { available: false, pending: false };
  if (!pluginEngineHasAccountPool(ref.engineKey)) return { available: !accountId, pending: false };
  const state = currentRuntime();
  const isOwnerValid = () => runtime === state && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  if (!isOwnerValid()) return { available: false, pending: false };

  const evaluate = (afterBudget: boolean): { usable: boolean; probeIds: string[] } => {
    const latestRef = resolvePluginEngineProvider(providerId);
    if (!latestRef || !pluginEngineHasAccountPool(latestRef.engineKey)) return { usable: false, probeIds: [] };
    const pool = effectivePluginEnginePool(latestRef.engineKey);
    const raw = providerAccounts(pool, latestRef.suffix);
    if (raw.length === 0) return { usable: false, probeIds: [] };
    const now = Date.now();
    const reportsUsage = Boolean(liveEngine(latestRef.engineKey)?.reportsUsage);
    const requireReport = pluginAccountModelSource(latestRef.engineKey, model) === 'reported';

    const evaluateSlot = (account: PluginEngineAccountConfig, ignoreCooling: boolean): 'usable' | 'blocked' | 'probe' => {
      if (account.paused) return 'blocked';
      if ([...state.logins.values()].some((login) => login.engineKey === latestRef.engineKey && login.accountId === account.id)) {
        return 'blocked';
      }
      if (!ignoreCooling && model !== undefined && accountCooling(state, latestRef.engineKey, account.id, model)) {
        return 'blocked';
      }
      const key = accountKey(latestRef.engineKey, account.id);
      const snapshot = state.status.get(key);
      const statusFresh = isStatusFresh(snapshot, now);
      const usageCached = state.usage.get(key);
      const usageFresh = !reportsUsage || isUsageFresh(usageCached, now);
      const usageLimited = model !== undefined && pluginUsageState(usageCached?.usage, model, now, latestRef.engineKey).limited;
      if (usageFresh && usageLimited) return 'blocked';
      const supported = admissibleFor(snapshot, account) && accountOffersModelForSession(
        state, latestRef.engineKey, pool, account, snapshot, model, requireReport, now,
        { session: options?.session, verifySessionOwnership: true },
      );
      if (statusFresh && !supported) return 'blocked';
      if (supported && !usageLimited && ((statusFresh && usageFresh) || afterBudget)) return 'usable';
      return 'probe';
    };

    if (accountId !== undefined) {
      const account = raw.find((entry) => entry.id === accountId);
      if (!account) return { usable: false, probeIds: [] };
      const stateOfSlot = evaluateSlot(account, false);
      if (stateOfSlot === 'usable') return { usable: true, probeIds: [] };
      if (stateOfSlot === 'blocked') return { usable: false, probeIds: [] };
      return { usable: false, probeIds: [account.id] };
    }

    const distinctActiveAccounts = new Set(raw.filter((account) => !account.paused).map((account) => {
      const snap = state.status.get(accountKey(latestRef.engineKey, account.id));
      return snap?.status?.state === 'signed-in' && snap.status.fingerprint
        ? `fp:${snap.status.fingerprint}` : `id:${account.id}`;
    })).size;
    const ignoreCooling = distinctActiveAccounts < 2;
    const probeIds: string[] = [];
    for (const account of raw) {
      const stateOfSlot = evaluateSlot(account, ignoreCooling);
      if (stateOfSlot === 'usable') return { usable: true, probeIds: [] };
      if (stateOfSlot === 'probe') probeIds.push(account.id);
    }
    return { usable: false, probeIds };
  };

  const mode = options?.mode ?? 'wait';
  const first = evaluate(false);
  if (first.usable) return { available: true, pending: false };
  if (first.probeIds.length === 0) return { available: false, pending: false };
  if (mode === 'cached') return { available: false, pending: true };

  const now = Date.now();
  const reportsUsage = Boolean(liveEngine(ref.engineKey)?.reportsUsage);
  const pending = new Set<Promise<unknown>>();
  for (const id of first.probeIds) {
    const key = accountKey(ref.engineKey, id);
    const statusFresh = isStatusFresh(state.status.get(key), now);
    const usageFresh = !reportsUsage || isUsageFresh(state.usage.get(key), now);
    if (statusFresh && usageFresh) continue;
    const read = readAccountStatusAndUsage(state, ref, id, {
      skipStatus: statusFresh,
      skipUsage: usageFresh,
    });
    pending.add(read);
    void read.finally(() => pending.delete(read)).catch(() => {});
  }
  if (pending.size === 0) {
    const settled = evaluate(true);
    return { available: settled.usable, pending: false };
  }

  let waitPromise: Promise<boolean> | null = null;
  const waitRemaining = (): Promise<boolean> => {
    waitPromise ??= (async () => {
      while (pending.size > 0) {
        await Promise.race(pending);
        if (!isOwnerValid()) return false;
        const next = evaluate(true);
        if (next.usable) return true;
        if (next.probeIds.length === 0) return false;
      }
      if (!isOwnerValid()) return false;
      return evaluate(true).usable;
    })();
    return waitPromise;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([...pending]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, SELECTION_READ_BUDGET_MS); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!isOwnerValid()) return { available: false, pending: false };
  const afterBudget = evaluate(true);
  if (afterBudget.usable) return { available: true, pending: false };
  const stillPending = pending.size > 0 && afterBudget.probeIds.length > 0;
  if (mode === 'budget') {
    return stillPending
      ? { available: false, pending: true, wait: waitRemaining }
      : { available: false, pending: false };
  }
  if (!stillPending) return { available: false, pending: false };
  return { available: await waitRemaining(), pending: false };
}

export async function checkLocalPluginEngineCandidateAvailable(
  providerId: string,
  model?: string,
  accountId?: string,
  options?: LocalPluginEngineCandidateProbeOptions,
): Promise<boolean> {
  return (await probeLocalPluginEngineCandidateAvailable(providerId, model, accountId, options)).available;
}

export function pluginEngineAccountOffered(providerId: string, accountId: string): boolean {
  const ref = parsePluginEngineProviderId(providerId);
  return !!ref && providerAccounts(effectivePluginEnginePool(ref.engineKey), ref.suffix).some(account => account.id === accountId);
}

export async function bindSessionPluginEngineAccount(
  sessionId: string,
  providerId: string,
  accountId: string,
  options: TaskAccountBindingOptions = {},
): Promise<boolean> {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return false;
  const hasAccount = () => providerAccounts(effectivePluginEnginePool(ref.engineKey), ref.suffix)
    .some(account => account.id === accountId);
  if (!hasAccount()) return false;
  const key = `task:${sessionId}`;
  const existing = readPluginEngineBinding(ref.engineKey, key);
  if (existing && !options.replace) return existing.accountId === accountId;
  const native = options.sdkSessionId ? readPluginEngineBinding(ref.engineKey, `native:${options.sdkSessionId}`) : undefined;
  const prepare = needsAccountRecovery(accountId, existing?.accountId, native?.accountId) && options.prepareChange;
  if (prepare && (!await prepare() || !hasAccount())) return false;
  await writePluginEngineBindings(ref.engineKey, [key], accountId, providerId, options);
  return true;
}

export function readSessionBoundPluginEngineAccount(
  sessionId: string,
  providerId: string,
  nativeSessionId?: string | null,
): string | undefined {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return undefined;
  if (nativeSessionId) {
    const nativeBound = readPluginEngineBinding(ref.engineKey, `native:${nativeSessionId}`)?.accountId;
    if (nativeBound) return nativeBound;
    if (pluginEngineHasAccountPool(ref.engineKey)) return 'default';
  }
  return readPluginEngineBinding(ref.engineKey, `task:${sessionId}`)?.accountId;
}

export async function clearSessionPluginEngineAccount(
  sessionId: string,
  providerId: string,
): Promise<boolean> {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return false;
  const key = `task:${sessionId}`;
  if (!readPluginEngineBinding(ref.engineKey, key)) return false;
  await deletePluginEngineBindings(ref.engineKey, [key]);
  return true;
}

function dirOf(ref: { ghostId: string; harnessId: string }, accountId: string): string | undefined {
  return accountId === 'default' ? undefined : pluginEngineAccountDir(ref.ghostId, ref.harnessId, accountId);
}

function invalidateAccountHarnessUsage(
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
): void {
  let dir: string | undefined;
  try {
    dir = dirOf(ref, accountId);
  } catch {
    return;
  }
  invalidatePluginHarnessUsage(ref.engineKey, dir);
}

export function displayIdentity(status: GhostHarnessAccountStatus | null | undefined): string | undefined {
  return status?.identity?.email ?? status?.identity?.name ?? status?.identity?.detail;
}

function reportedModelSet(status: GhostHarnessAccountStatus | null | undefined): Set<string> | undefined {
  return status?.state === 'signed-in' && Array.isArray(status.models) ? new Set(status.models) : undefined;
}

function sameReportedModels(
  left: GhostHarnessAccountStatus | null | undefined,
  right: GhostHarnessAccountStatus | null | undefined,
): boolean {
  const a = reportedModelSet(left);
  const b = reportedModelSet(right);
  if (!a && !b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const model of a) {
    if (!b.has(model)) return false;
  }
  return true;
}

type StatusReadCadence = 'foreground' | 'passive' | 'background';

async function readStatus(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  force: boolean | 'retry' = false,
  cadence: StatusReadCadence = 'foreground',
): Promise<StatusSnapshot> {
  const key = accountKey(ref.engineKey, accountId);
  const cached = state.status.get(key);
  const now = Date.now();
  const fresh = cadence === 'background'
    ? isBackgroundStatusFresh(state, key, cached, now)
    : cadence === 'passive' && cached?.failed
      ? isBackgroundStatusFresh(state, key, cached, now)
      : isStatusFresh(cached, now);
  if (!force && fresh) return cached!;
  const flight = state.statusFlights.get(key);
  if (flight && force !== true) return flight;
  const requestedAt = now;
  const attemptActivitySeq = state.statusActivitySeq.get(key) ?? 0;
  const read: Promise<StatusSnapshot> = (async (): Promise<StatusSnapshot> => {
    try {
      const status = await readPluginHarnessAccountStatus(ref.engineKey, dirOf(ref, accountId));
      return { status, failed: status === null, at: Date.now(), requestedAt };
    } catch {
      return { status: null, failed: true, at: Date.now(), requestedAt };
    }
  })().then(snapshot => {
    if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return snapshot;
    const current = state.statusFlights.get(key);
    if (current !== read) return current ?? state.status.get(key) ?? snapshot;
    snapshot.at = Date.now();
    const previous = state.status.get(key);
    const status = snapshot.status;
    if (snapshot.failed) {
      snapshot.lastKnownSignedOut = previous?.status?.state === 'signed-out' || previous?.lastKnownSignedOut;
      if (!hasActiveLogin(state, ref.engineKey, accountId)) snapshot.confirmedPlan = previous?.confirmedPlan;
      if (cadence !== 'foreground') {
        const failures = (previous?.backgroundFailures ?? 0) + 1;
        snapshot.backgroundFailures = failures;
        if (failures >= 2) {
          const backoffMs = nextExponentialBackoffMs(previous?.backoffMs ?? 0, ADAPTIVE_QUOTA_TIERS.pluginHarness);
          snapshot.backoffMs = backoffMs;
          snapshot.backoffUntil = backoffMs > 0 ? snapshot.at + backoffMs : 0;
        } else {
          snapshot.backoffMs = 0;
          snapshot.backoffUntil = 0;
        }
      } else {
        snapshot.backgroundFailures = previous?.backgroundFailures ?? 0;
        snapshot.backoffMs = previous?.backoffMs ?? 0;
        snapshot.backoffUntil = previous?.backoffUntil ?? 0;
      }
    } else {
      snapshot.backgroundFailures = 0;
      snapshot.backoffMs = 0;
      snapshot.backoffUntil = 0;
      snapshot.refreshedActivitySeq = Math.max(previous?.refreshedActivitySeq ?? 0, attemptActivitySeq);
      if (status?.state === 'signed-in' && !status.verification && status.plan && status.identity?.email?.trim()) {
        snapshot.confirmedPlan = { email: status.identity.email, plan: status.plan };
      }
    }
    const priorLogin = previous?.quotaLogin;
    const reportedIdentity = quotaAccountIdentity(snapshot.status);
    snapshot.quotaLogin = snapshot.failed || (reportedIdentity && priorLogin?.identity === reportedIdentity)
      ? priorLogin : reportedIdentity ? { identity: reportedIdentity } : undefined;
    const identityChanged = priorLogin !== snapshot.quotaLogin;
    if (identityChanged && priorLogin) priorLogin.recent = undefined;
    const catalog = state.modelCatalogs.get(key);
    const previousKey = catalog?.key;
    if (status?.state === 'signed-in') {
      const identity = reportedIdentity ?? displayIdentity(status)?.trim().toLowerCase();
      const digest = createHash('sha256').update(JSON.stringify([accountId, identity])).digest('hex');
      const catalogKey = `${key}|${digest}`;
      snapshot.catalogKey = catalogKey;
      if (catalog && !previousKey && !needsVerification(snapshot) && !hasActiveLogin(state, ref.engineKey, accountId)) {
        catalog.key = catalogKey;
      } else if (previousKey !== catalogKey) {
        state.modelCatalogs.set(key, { key: catalogKey });
        state.failedResumeModels.delete(key);
      }
    } else if (!snapshot.failed) {
      state.modelCatalogs.delete(key);
      state.failedResumeModels.delete(key);
    }
    state.status.set(key, snapshot);
    const currentCatalog = state.modelCatalogs.get(key);
    const catalogChanged = previousKey !== currentCatalog?.key;
    if (accountId === 'default' && (status?.state === 'signed-out' || (catalog && catalog !== currentCatalog))) {
      rememberPluginHarnessModels(ref.engineKey, []);
    }
    if (status && (!previous || catalogChanged || status.state === 'signed-out')) {
      forgetPluginAccountModels(key, currentCatalog?.key);
    }
    if (currentCatalog?.key && currentCatalog.pending) {
      const models = currentCatalog.pending;
      delete currentCatalog.pending;
      rememberPluginHarnessModels(ref.engineKey, []);
      rememberPluginHarnessModels(currentCatalog.key, models);
    }
    const poolAccount = effectivePluginEnginePool(ref.engineKey).accounts.find(entry => entry.id === accountId);
    if (!snapshot.failed && snapshot.confirmedPlan && poolAccount && signedInFor(snapshot, poolAccount)) {
      const { email, plan } = snapshot.confirmedPlan;
      snapshot.capacityPlan = reconcilePluginCapacityPlan(ref.engineKey, accountId, email, plan, snapshot.at);
    }
    const admissibilityChanged = poolAccount
      ? admissibleFor(previous, poolAccount) !== admissibleFor(snapshot, poolAccount)
      : (previous ? previous.status?.state !== snapshot.status?.state || previous.failed !== snapshot.failed : snapshot.status?.state === 'signed-in');
    if (
      admissibilityChanged
      || catalogChanged
      || (previousKey && !isStatusFresh(previous, snapshot.at))
      || previous?.capacityPlan !== snapshot.capacityPlan
      || (previous !== undefined && (previous.status?.state !== snapshot.status?.state || previous.failed !== snapshot.failed))
      || needsVerification(previous) !== needsVerification(snapshot)
      || !sameReportedModels(previous?.status, snapshot.status)
    )
      changed(ref.engineKey);
    else if (previous && identityChanged) quotaModelsChanged();
    const hadUsage = !!state.usage.get(key)?.usage;
    const hadLastQuota = !!state.usage.get(key)?.lastQuota;
    const identity = displayIdentity(snapshot.status);
    const previousSignedInIdentity = previous?.status?.state === 'signed-in'
      ? displayIdentity(previous.status)?.trim()
      : undefined;
    const currentIdentity = snapshot.status?.state === 'signed-in'
      ? identity?.trim()
      : undefined;
    const baselineIdentity = previousSignedInIdentity
      || ((!previous || previous.failed || previous.status?.state === 'signed-in')
        ? poolAccount?.lastConfirmedIdentity?.trim()
        : undefined);
    const displayIdentityChanged = Boolean(baselineIdentity && currentIdentity)
      && baselineIdentity!.toLowerCase() !== currentIdentity!.toLowerCase();
    const coldIdentityUnverified = (!previous || previous.failed)
      && snapshot.status?.state === 'signed-in'
      && (!baselineIdentity || !currentIdentity);
    const accountIdentityChanged = Boolean(
      (previous?.quotaLogin && snapshot.quotaLogin && identityChanged)
      || displayIdentityChanged,
    );
    if (blocksUsage(snapshot) && (hadUsage || hadLastQuota || previous === undefined || (previous.status?.state === 'signed-in' && !blocksUsage(previous)))) {
      invalidateAccountHarnessUsage(ref, accountId);
      invalidatePoolAccountUsage(state, ref.engineKey, accountId, { keepNullEntry: hadUsage || hadLastQuota });
      if (hadUsage) changed(ref.engineKey, 'usage');
    } else if (accountIdentityChanged) {
      invalidateAccountHarnessUsage(ref, accountId);
      invalidatePoolAccountUsage(state, ref.engineKey, accountId);
      if (hadUsage) changed(ref.engineKey, 'usage');
      if (snapshot.status?.state === 'signed-in' && !blocksUsageFor(snapshot, ref.engineKey, accountId) && isPoolMember(ref.engineKey, accountId)) {
        void readUsage(state, ref, accountId, true).catch(() => {});
      }
    } else if (coldIdentityUnverified) {
      if (!canReadPersistedUsageSnapshots()) {
        state.usageSkipHydration.add(key);
      } else {
        const existingUsage = state.usage.get(key);
        const hydrationPending = (state.usageHydrationPending.get(key) ?? 0) > 0;
        const liveProbeRunning = state.usageFlights.has(key) && !hydrationPending;
        const liveValuePresent = Boolean(existingUsage && !existingUsage.hydrated);
        if (existingUsage?.hydrated || hydrationPending) {
          invalidateAccountHarnessUsage(ref, accountId);
          invalidatePoolAccountUsage(state, ref.engineKey, accountId);
          if (hadUsage) changed(ref.engineKey, 'usage');
          if (!blocksUsageFor(snapshot, ref.engineKey, accountId) && isPoolMember(ref.engineKey, accountId)) {
            void readUsage(state, ref, accountId, true).catch(() => {});
          }
        } else if (!liveProbeRunning && !liveValuePresent) {
          invalidateAccountHarnessUsage(ref, accountId);
          invalidatePoolAccountUsage(state, ref.engineKey, accountId);
        } else {
          state.usageSkipHydration.add(key);
        }
      }
    }
    if (needsVerification(previous) && !needsVerification(snapshot) && snapshot.status?.state === 'signed-in') {
      const verificationGen = state.usageGeneration.get(key) ?? 0;
      void (async () => {
        await state.usageFlights.get(key)?.complete.catch(() => {});
        const current = state.status.get(key);
        if (
          runtime !== state
          || state.owner !== activeOwnerScopeKey()
          || isAppSessionBoundaryPending()
          || (state.usageGeneration.get(key) ?? 0) !== verificationGen
          || !isPoolMember(ref.engineKey, accountId)
          || current?.status?.state !== 'signed-in'
          || blocksUsageFor(current, ref.engineKey, accountId)
        ) return;
        invalidateAccountHarnessUsage(ref, accountId);
        invalidatePoolAccountUsage(state, ref.engineKey, accountId);
        await readUsage(state, ref, accountId, true);
      })().catch(() => {});
    }
    if (snapshot.status?.state === 'signed-in' && identity) void rememberIdentity(ref.engineKey, accountId, identity);
    return snapshot;
  });
  state.statusFlights.set(key, read);
  void read.finally(() => { if (state.statusFlights.get(key) === read) state.statusFlights.delete(key); }).catch(() => {});
  return read;
}

async function rememberIdentity(engineKey: string, accountId: string, identity: string): Promise<void> {
  const pool = readPluginEnginePool(engineKey)
    ?? (accountId === 'default' && liveEngine(engineKey)?.accounts?.methods.length ? effectivePluginEnginePool(engineKey) : null);
  const account = pool?.accounts.find(entry => entry.id === accountId);
  if (!account || account.lastConfirmedIdentity === identity) return;
  const relogin = account.reloginIdentity;
  if (relogin && relogin.toLowerCase() !== identity.toLowerCase()) return;
  try {
    await updatePluginEnginePool(engineKey, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => entry.id !== accountId || entry.reloginIdentity !== relogin
        || entry.lastConfirmedIdentity !== account.lastConfirmedIdentity ? entry : {
          ...entry, lastConfirmedIdentity: identity, reloginIdentity: undefined,
        }),
    }));
  } catch (error) {
    log.warn('plugin engine accounts: saving identity failed', { error: error instanceof Error ? error.name : typeof error });
  }
}

interface UsageReadOutcome {
  usage: GhostHarnessUsage | null;
  failed: boolean;
}

function isPoolMember(engineKey: string, accountId: string): boolean {
  return effectivePluginEnginePool(engineKey).accounts.some(entry => entry.id === accountId);
}

async function readAccountStatusAndUsage(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  options: {
    statusRead?: Promise<StatusSnapshot>;
    statusForce?: boolean | 'retry';
    statusCadence?: StatusReadCadence;
    usageForce?: boolean | 'usage-only';
    skipStatus?: boolean;
    skipUsage?: boolean;
    firstReading?: boolean;
    treatAsActive?: boolean;
  } = {},
): Promise<{ status: StatusSnapshot | undefined; usage: GhostHarnessUsage | null; failed: boolean }> {
  const key = accountKey(ref.engineKey, accountId);
  const genBefore = state.usageGeneration.get(key) ?? 0;
  let releaseWaiter: (() => void) | undefined;
  const usageRead: Promise<UsageReadOutcome> = options.skipUsage
    ? Promise.resolve({
      usage: state.usage.get(key)?.usage ?? null,
      failed: state.usage.get(key)?.failed === true,
    })
    : (() => {
      const invalidated = new Promise<UsageReadOutcome>((resolve) => {
        const wake = () => resolve({ usage: null, failed: false });
        let waiters = state.usageInvalidationWaiters.get(key);
        if (!waiters) {
          waiters = new Set();
          state.usageInvalidationWaiters.set(key, waiters);
        }
        waiters.add(wake);
        releaseWaiter = () => {
          const active = state.usageInvalidationWaiters.get(key);
          if (!active) return;
          active.delete(wake);
          if (active.size === 0) state.usageInvalidationWaiters.delete(key);
        };
      });
      return Promise.race([
        readUsageOutcome(
          state,
          ref,
          accountId,
          options.usageForce,
          options.firstReading,
          options.treatAsActive,
        ).catch(() => ({ usage: null, failed: false })),
        invalidated,
      ]).finally(() => { releaseWaiter?.(); });
    })();
  const [status, outcome] = await Promise.all([
    options.skipStatus
      ? Promise.resolve(state.status.get(key))
      : (options.statusRead ?? readStatus(state, ref, accountId, options.statusForce, options.statusCadence)).catch(() => undefined),
    usageRead,
  ]);
  if ((state.usageGeneration.get(key) ?? 0) === genBefore) {
    return { status, usage: outcome.usage, failed: outcome.failed };
  }
  const latestStatus = state.status.get(key) ?? status;
  if (
    runtime !== state
    || state.owner !== activeOwnerScopeKey()
    || isAppSessionBoundaryPending()
    || !latestStatus
    || blocksUsageFor(latestStatus, ref.engineKey, accountId)
    || hasActiveLogin(state, ref.engineKey, accountId)
    || !isPoolMember(ref.engineKey, accountId)
  ) {
    return { status: latestStatus, usage: null, failed: false };
  }
  const refreshed = await readUsageOutcome(
    state,
    ref,
    accountId,
    options.usageForce || true,
    options.firstReading,
    options.treatAsActive,
  ).catch(() => ({ usage: null, failed: false }));
  return { status: latestStatus, usage: refreshed.usage, failed: refreshed.failed };
}

function invalidatePoolAccountUsage(
  state: RuntimeState,
  engineKey: string,
  accountId: string,
  options?: { keepNullEntry?: boolean },
): void {
  const key = accountKey(engineKey, accountId);
  const nextGen = (state.usageGeneration.get(key) ?? 0) + 1;
  state.usageGeneration.set(key, nextGen);
  state.usageSkipHydration.add(key);
  state.usageFlights.delete(key);
  const waiters = state.usageInvalidationWaiters.get(key);
  if (waiters) {
    state.usageInvalidationWaiters.delete(key);
    for (const wake of waiters) wake();
  }
  if (options?.keepNullEntry) {
    state.usage.set(key, { usage: null, at: Date.now() });
  } else {
    state.usage.delete(key);
  }
  const persistKey = usagePersistenceKey('plugin-pool-usage', [engineKey, accountId]);
  void writePersistedUsageSnapshot(persistKey, null, {
    isCurrent: () => runtime === state
      && state.owner === activeOwnerScopeKey()
      && !isAppSessionBoundaryPending(),
  }).catch(() => undefined);
}

async function readUsageOutcome(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  force: boolean | 'usage-only' = false,
  firstReading = force === 'usage-only',
  treatAsActive = false,
): Promise<UsageReadOutcome> {
  if (!liveEngine(ref.engineKey)?.reportsUsage) return { usage: null, failed: false };
  const key = accountKey(ref.engineKey, accountId);
  const persistKey = usagePersistenceKey('plugin-pool-usage', [ref.engineKey, accountId]);
  const startGen = state.usageGeneration.get(key) ?? 0;
  const isCurrent = () =>
    runtime === state
    && state.owner === activeOwnerScopeKey()
    && !isAppSessionBoundaryPending()
    && (state.usageGeneration.get(key) ?? 0) === startGen;
  let cached = state.usage.get(key);
  if (!cached && canReadPersistedUsageSnapshots() && !state.usageSkipHydration.has(key)) {
    state.usageHydrationPending.set(key, (state.usageHydrationPending.get(key) ?? 0) + 1);
    let persisted: { data: GhostHarnessUsage; savedAt: number } | null = null;
    try {
      persisted = await readPersistedUsageSnapshot<GhostHarnessUsage>(persistKey, {
        validate: (value) => parseGhostHarnessUsage(value) ?? null,
      });
    } finally {
      const remaining = (state.usageHydrationPending.get(key) ?? 1) - 1;
      if (remaining > 0) state.usageHydrationPending.set(key, remaining);
      else state.usageHydrationPending.delete(key);
    }
    if (!isCurrent()) return { usage: null, failed: false };
    cached = state.usage.get(key);
    if (!cached && persisted && !state.usageSkipHydration.has(key) && !blocksUsageFor(state.status.get(key), ref.engineKey, accountId)) {
      cached = { usage: persisted.data, at: persisted.savedAt, timedOut: false, hydrated: true };
      state.usage.set(key, cached);
    }
  }
  if (!force && cached && Date.now() - cached.at < USAGE_FRESH_MS) return { usage: cached.usage, failed: false };
  const flight = state.usageFlights.get(key);
  if (flight) {
    const usage = await (firstReading ? flight.firstReading : flight.complete);
    return { usage, failed: flight.failed === true };
  }
  const firstPreview = Promise.withResolvers<GhostHarnessUsage>();
  const planAtRequest = state.status.get(key)?.capacityPlan;
  let pendingFlight: { failed?: boolean } | undefined;
  const read = (async () => {
    let timedOut = false;
    let failed = false;
    let usage: GhostHarnessUsage | null = null;
    let probeResult: GhostHarnessUsage | null | undefined;
    let probeStartedAtMs = 0;
    try {
      usage = await readPluginHarnessUsage(ref.engineKey, dirOf(ref, accountId), {
        force: Boolean(force),
        ...(treatAsActive ? { treatAsActive: true } : {}),
        onWorkerFailure: () => { failed = true; },
        onTimeout: () => { timedOut = true; },
        onPreview: value => {
          if (!isCurrent() || blocksUsageFor(state.status.get(key), ref.engineKey, accountId)) return;
          const current = state.usageFlights.get(key);
          if (!current) return;
          current.preview = value;
          firstPreview.resolve(value);
        },
        onProbeResult: (result, startedAtMs) => {
          probeResult = result;
          probeStartedAtMs = startedAtMs;
        },
      });
    } catch {
      failed = true;
      usage = cached?.usage ?? null;
    }
    const probedAt = Date.now();
    if (force !== 'usage-only' && probeResult !== undefined && isCurrent()) {
      await state.statusFlights.get(key)?.catch(() => {});
      const snapshot = state.status.get(key);
      if (
        isCurrent()
        && snapshot
        && !snapshot.failed
        && snapshot.status?.state === 'signed-in'
        && snapshot.requestedAt <= probedAt
        && (probeResult === null) !== needsVerification(snapshot)
      ) {
        await readStatus(state, ref, accountId, true);
      }
    }
    if (!isCurrent()) return null;
    if (blocksUsageFor(state.status.get(key), ref.engineKey, accountId)) {
      usage = null;
      timedOut = false;
      failed = false;
    }
    if (failed && usage === null) usage = cached?.usage ?? null;
    const readAt = Date.now();
    const previous = state.usage.get(key);
    const previousUsage = previous?.usage ?? null;
    const lastQuota = usage || blocksUsageFor(state.status.get(key), ref.engineKey, accountId) ? undefined : lastPluginQuota(previous);
    state.usage.set(key, { usage, at: failed ? cached?.at ?? 0 : readAt, timedOut, ...(failed ? { failed: true } : {}), ...(lastQuota ? { lastQuota } : {}) });
    if (!failed && !lastQuota) {
      if (usage !== null) state.usageSkipHydration.delete(key);
      void writePersistedUsageSnapshot(persistKey, routableHarnessUsage(usage) ?? null, {
        isCurrent,
      }).catch(() => undefined);
    }
    if (!failed && usage && state.status.get(key)?.capacityPlan === planAtRequest
      && (!planAtRequest || (usage === probeResult && probeStartedAtMs > planAtRequest.changedAtMs))) {
      observePluginEngineCapacityQuota(ref.engineKey, accountId, usage, readAt, undefined, planAtRequest);
    }
    if (!!cached?.timedOut !== timedOut || JSON.stringify(previousUsage) !== JSON.stringify(usage)) changed(ref.engineKey, 'usage');
    if (usage && probeResult) reconcileCoolingWithUsage(state, ref.engineKey, accountId, probeResult, readAt);
    if (pendingFlight) pendingFlight.failed = failed;
    return usage;
  })();
  const pending = { complete: read, firstReading: Promise.race([read, firstPreview.promise]), failed: false };
  pendingFlight = pending;
  state.usageFlights.set(key, pending);
  void pending.firstReading.catch(() => {});
  void read.finally(() => { if (state.usageFlights.get(key) === pending) state.usageFlights.delete(key); }).catch(() => {});
  return (firstReading ? pending.firstReading : read).then(usage => ({ usage, failed: pending.failed === true }));
}

async function readUsage(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  force: boolean | 'usage-only' = false,
  firstReading = force === 'usage-only',
  treatAsActive = false,
): Promise<GhostHarnessUsage | null> {
  return (await readUsageOutcome(state, ref, accountId, force, firstReading, treatAsActive)).usage;
}

function modelQuotaUsage(
  usage: GhostHarnessUsage | null | undefined,
  model: string | undefined,
  engineKey: string,
): GhostHarnessUsage | null | undefined {
  const labelModel = { id: concretePluginQuotaModel(model) };
  if (!usage?.windows || !labelModel.id || !isAntigravityProviderId(pluginEngineProviderId(engineKey))
    || !usage.windows.some(window => labelHasModelScope(window.label) && scopedLabelAppliesToModel(window.label, labelModel))) return usage;
  return { ...usage, windows: usage.windows.filter(window => window.models
    || !labelHasModelScope(window.label) || scopedLabelAppliesToModel(window.label, labelModel)) };
}

export function pluginUsageState(
  usage: GhostHarnessUsage | null | undefined,
  model: string | undefined,
  now: number,
  engineKey?: string,
) {
  const routable = routableHarnessUsage(usage);
  const allWindows = (engineKey ? modelQuotaUsage(routable, model, engineKey) : routable)?.windows ?? [];
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(allWindows);
  const windows = allWindows.filter(window => !window.models
    || (!!model && pluginWindowScopeAppliesToModel(window, { id: model }, hasResolvedModelScopes)));
  const live = windows.filter(window => window.resetsAt === undefined || window.resetsAt > now);
  const full = live.filter(window => window.remainingPercent <= 0);
  const timed = live.filter(window => window.windowMinutes !== undefined).map(window => ({
    usedPercent: 100 - window.remainingPercent,
    resetAtMs: window.resetsAt ?? null,
    windowMs: window.windowMinutes! * 60_000,
  }));
  const schedule = timed.length ? quotaWindowsScheduleState(timed, now) : null;
  const lefts = live.map(window => Math.max(0, window.remainingPercent)).filter(Number.isFinite);
  const minWindowLeft = lefts.length ? Math.min(...lefts) : undefined;
  return {
    limited: full.length > 0,
    resetAtMs: full.length > 0 && full.every(window => window.resetsAt !== undefined)
      ? Math.max(...full.map(window => window.resetsAt!)) : null,
    urgency: schedule?.urgency ?? null,
    fiveHourTight: schedule?.fiveHourTight ?? false,
    fiveHourLeft: schedule?.fiveHourLeft ?? null,
    ...(minWindowLeft !== undefined ? { minWindowLeft } : {}),
    headroom: schedule?.headroom ?? null,
  };
}

function lastPluginQuota(entry: PluginUsageEntry | undefined): PluginUsageEntry['lastQuota'] {
  return entry?.usage?.windows?.length ? { usage: entry.usage, at: entry.at } : entry?.lastQuota;
}

function pluginQuotaUnreadable(state: RuntimeState, engineKey: string, accountId: string, now: number): boolean {
  const key = accountKey(engineKey, accountId);
  if (!liveEngine(engineKey)?.reportsUsage || blocksUsage(state.status.get(key))) return false;
  const cached = state.usage.get(key);
  if (!cached) return true;
  if (cached.usage && !cached.failed) return false;
  const lastQuota = lastPluginQuota(cached);
  if (lastQuota) return now - lastQuota.at > PROVIDER_GROUP_USAGE_MAX_AGE_MS;
  return cached.failed === true && effectivePluginEnginePool(engineKey).accounts
    .some(account => !!lastPluginQuota(state.usage.get(accountKey(engineKey, account.id))));
}

function pluginReserveUsageState(state: RuntimeState, engineKey: string, accountId: string, model: string | undefined, now: number) {
  const entry = state.usage.get(accountKey(engineKey, accountId));
  return pluginUsageState(entry?.usage ?? entry?.lastQuota?.usage, model, now, engineKey);
}

function pluginReserveHold(
  state: RuntimeState, engineKey: string, accountId: string, model: string | undefined, reservePercent: number, now: number,
): PoolReserveHold | null {
  if (reservePercent <= 0) return null;
  if (pluginQuotaUnreadable(state, engineKey, accountId, now)) return 'quotaUnreadable';
  const usage = pluginReserveUsageState(state, engineKey, accountId, model, now);
  return usage.limited || (usage.minWindowLeft != null && usage.minWindowLeft <= reservePercent) ? 'belowReserve' : null;
}

async function readReserveUsage(state: RuntimeState, ref: PluginEngineProviderRef, accountId: string, reservePercent: number): Promise<void> {
  await readUsage(state, ref, accountId);
  if (reservePercent > 0 && runtime === state && pluginQuotaUnreadable(state, ref.engineKey, accountId, Date.now()))
    await readUsage(state, ref, accountId, true);
}

function sharedGeminiCoolingScopes(
  engineKey: string,
  usage: GhostHarnessUsage | null | undefined,
  scope: string,
  resetAt: number | null,
  now: number,
): string[] {
  if (usage?.windowsTruncated || !scope.startsWith('model:gemini-') || resetAt === null || resetAt <= now
    || !isAntigravityProviderId(pluginEngineProviderId(engineKey))) return [];
  const model = scope.slice('model:'.length);
  const matches = usage?.windows?.filter(window => window.resetsAt === resetAt && window.models?.includes(model));
  if (matches?.length !== 1 || !matches[0]?.models) return [];
  return matches[0].models.map(coolingScope).filter(key => key !== scope && key.startsWith('model:gemini-'));
}

function accountCooling(state: Pick<RuntimeState, 'cooling'>, engineKey: string, accountId: string, model: string | undefined) {
  const scopes = currentCooling(state.cooling.get(accountKey(engineKey, accountId)), Date.now());
  const accountWide = scopes[''];
  const modelScope = model ? scopes[coolingScope(model)] : undefined;
  const until = Math.max(accountWide ?? 0, modelScope ?? 0);
  return until > 0 ? { until, modelLimited: modelScope !== undefined } : undefined;
}

function persistCooling(state: RuntimeState, engineKey: string, accountId: string): void {
  const scopes = state.cooling.get(accountKey(engineKey, accountId));
  if (!scopes) return;
  void writePluginEngineAccountCooling({ [engineKey]: { [accountId]: scopes } });
}

function quotaAccountIdentity(status: GhostHarnessAccountStatus | null): string | null {
  if (status?.state !== 'signed-in') return null;
  const email = status.identity?.email?.trim().toLowerCase();
  return status.fingerprint ? `fp:${status.fingerprint}` : email ? `email:${email}` : null;
}

export function readLocalPluginAccountQuotaModels(engineKey: string, accountId: string, nowMs: number): readonly string[] {
  return localQuotaModels(currentRuntime(), accountKey(engineKey, accountId), nowMs);
}

export function concretePluginQuotaModel(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : '';
  return id === PLUGIN_ENGINE_DEFAULT_MODEL || id === 'unknown' ? '' : id;
}

function localQuotaModels(state: RuntimeState, key: string, nowMs: number): readonly string[] {
  const snapshot = state.status.get(key);
  if (!snapshot?.quotaLogin || snapshot.failed) return [];
  const login = snapshot.quotaLogin;
  const running = new Set<string>();
  for (const dispatch of state.running.get(key)?.values() ?? []) {
    if (!dispatch) continue;
    if (!dispatch.login) return [];
    if (dispatch.login !== login) continue;
    if (!dispatch.model) return [];
    running.add(dispatch.model);
  }
  if (running.size) return [...running];
  return login.recent && nowMs - login.recent.at < QUOTA_FOCUS_MAX_AGE_MS ? login.recent.models : [];
}

function hasDispatchedCurrentLogin(state: RuntimeState, key: string): boolean {
  const snapshot = state.status.get(key);
  if (!snapshot?.quotaLogin || snapshot.failed) return false;
  return [...state.running.get(key)?.values() ?? []].some(dispatch =>
    dispatch !== undefined && (dispatch.login === undefined || dispatch.login === snapshot.quotaLogin));
}

function reconcileCoolingWithUsage(
  state: RuntimeState,
  engineKey: string,
  accountId: string,
  usage: GhostHarnessUsage,
  now: number,
): void {
  if (usage.windowsTruncated) return;
  const key = accountKey(engineKey, accountId);
  const scopes = currentCooling(state.cooling.get(key), now);
  const entries = Object.entries(scopes);
  if (!entries.length) return;
  const allWindows = usage.windows ?? [];
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(allWindows);
  const liveWindows = allWindows.filter(window => window.resetsAt === undefined || window.resetsAt > now);
  if (!liveWindows.length) return;
  const recorded = state.coolingRecordedAt.get(key);
  const cleared: string[] = [];
  for (const [scope] of entries) {
    if (!scope) continue;
    const recordedAt = recorded?.[scope] ?? state.coolingLoadedAt;
    if (usage.updatedAt <= recordedAt) continue;
    let matching: typeof liveWindows;
    if (scope.startsWith('model:')) {
      const modelId = scope.slice('model:'.length);
      const scopedWindows = new Set(modelQuotaUsage(usage, modelId, engineKey)?.windows ?? []);
      matching = liveWindows.filter(window => scopedWindows.has(window)
        && pluginWindowScopeAppliesToModel(window, { id: modelId }, hasResolvedModelScopes));
    } else if (scope.startsWith('claude:')) {
      const family = scope.slice('claude:'.length);
      const claudeModel = `claude-${family}`;
      const labelScopedUsage = modelQuotaUsage(usage, claudeModel, engineKey);
      const labelScoped = labelScopedUsage !== usage;
      const labelScopedWindows = new Set(labelScopedUsage?.windows ?? []);
      matching = liveWindows.filter(window => !window.models
        ? !labelScoped || (labelScopedWindows.has(window)
          && (!labelHasModelScope(window.label) || scopedLabelAppliesToModel(window.label, { id: claudeModel })))
        : (hasResolvedModelScopes || window.models.length > 0
          ? window.models.some(m => claudeModelFamily(m) === family)
          : pluginWindowScopeAppliesToModel(window, { id: claudeModel }, false)));
    } else {
      continue;
    }
    if (matching.length > 0 && matching.every(window => window.remainingPercent >= USAGE_RECOVERY_CLEAR_COOLING_MIN_PERCENT)) {
      cleared.push(scope);
    }
  }
  if (!cleared.length) return;
  for (const scope of cleared) {
    delete scopes[scope];
    if (recorded) delete recorded[scope];
  }
  if (Object.keys(scopes).length > 0) state.cooling.set(key, scopes);
  else state.cooling.delete(key);
  if (recorded && Object.keys(recorded).length === 0) state.coolingRecordedAt.delete(key);
  void clearPluginEngineAccountCooling(engineKey, accountId, cleared);
  changed(engineKey);
}

function needsVerification(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot?.status?.state === 'signed-in' && !!snapshot.status.verification;
}

function blocksUsage(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot?.status?.state === 'signed-out' || needsVerification(snapshot);
}

function blocksUsageFor(
  snapshot: StatusSnapshot | undefined,
  engineKey: string,
  accountId: string,
): boolean {
  if (blocksUsage(snapshot)) return true;
  if (snapshot?.status?.state !== 'signed-in') return false;
  const account = effectivePluginEnginePool(engineKey).accounts.find(entry => entry.id === accountId);
  return Boolean(account?.reloginIdentity && !signedInFor(snapshot, account));
}

function signedInFor(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig): boolean {
  if (snapshot?.status?.state !== 'signed-in') return false;
  if (account.reloginIdentity) {
    const identity = displayIdentity(snapshot.status);
    return !!identity && identity.toLowerCase() === account.reloginIdentity.toLowerCase();
  }
  return true;
}

function identityUnconfirmed(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig): boolean {
  return !!account.reloginIdentity && (!snapshot?.status || snapshot.failed
    || (snapshot.status.state === 'signed-in' && !displayIdentity(snapshot.status)?.trim()));
}

function assertBoundIdentity(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig): void {
  if (identityUnconfirmed(snapshot, account))
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Could not confirm the task subscription account. Please retry.');
  if (snapshot && !snapshot.failed && !signedInFor(snapshot, account))
    throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
}

function recheckBoundIdentity(state: RuntimeState, ref: PluginEngineProviderRef, id: string): Promise<void> | undefined {
  const key = accountKey(ref.engineKey, id);
  const snapshot = state.status.get(key);
  const flight = state.statusFlights.get(key);
  if (!flight && snapshot?.status && (snapshot.status.state === 'signed-out' || displayIdentity(snapshot.status)?.trim())) return;
  assertOwner(state);
  const account = effectivePluginEnginePool(ref.engineKey).accounts.find(entry => entry.id === id);
  if (!account?.reloginIdentity || account.paused || hasActiveLogin(state, ref.engineKey, id)) return;
  const expected = account.reloginIdentity.toLowerCase();
  return (flight ?? readStatus(state, ref, id, 'retry')).then(() => {
    assertOwner(state);
    const latest = effectivePluginEnginePool(ref.engineKey).accounts.find(entry => entry.id === id);
    if (runtime !== state || !latest || latest.paused || (latest.reloginIdentity ?? latest.lastConfirmedIdentity)?.toLowerCase() !== expected)
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account changed');
    assertBoundIdentity(state.status.get(key), account);
  });
}

function admissibleFor(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig): boolean {
  if (needsVerification(snapshot)) return false;
  if (signedInFor(snapshot, account)) return true;
  return account.id === 'default' && !account.reloginIdentity && (!snapshot || snapshot.failed);
}

function pluginAccountModelSource(engineKey: string, model: string | undefined): 'declared' | 'reported' | null {
  const harness = liveEngine(engineKey);
  if (!model || model === PLUGIN_ENGINE_DEFAULT_MODEL || !harness || !supportsAccountModels(harness)) return null;
  return harness.models?.some(item => item.id === model) ? 'declared' : 'reported';
}

export function accountOffersSwitchModel(
  providerId: string, accountId: string, model: string, role: 'bound' | 'replacement' = 'replacement',
): boolean {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return false;
  const source = pluginAccountModelSource(ref.engineKey, model);
  const account = listPluginEnginePoolSources(providerId, model)?.find(entry => entry.id === accountId);
  if (!source || !account?.admissible) return false;
  if (source === 'reported' || role === 'bound') return true;
  return !!account.supportedModelIds?.has(model) || !!account.inheritsEngineModels;
}

export async function needsPluginAccountModelHandoff(
  providerId: string,
  accountId: string,
  model: string,
  session?: PluginEngineSessionLookup,
): Promise<boolean> {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginAccountModelSource(ref.engineKey, model)) return false;
  const state = currentRuntime();
  const account = providerAccounts(effectivePluginEnginePool(ref.engineKey), ref.suffix).find(entry => entry.id === accountId);
  if (account && !account.paused && !hasActiveLogin(state, ref.engineKey, accountId)) {
    await readStatus(state, ref, accountId);
    assertOwner(state);
  }
  const latestPool = effectivePluginEnginePool(ref.engineKey);
  const latestAccount = providerAccounts(latestPool, ref.suffix).find(entry => entry.id === accountId);
  const snapshot = state.status.get(accountKey(ref.engineKey, accountId));
  const requireReport = pluginAccountModelSource(ref.engineKey, model) === 'reported';
  if (!latestAccount || latestAccount.paused || hasActiveLogin(state, ref.engineKey, accountId)) return true;
  if (!admissibleFor(snapshot, latestAccount)) return true;
  return !accountOffersModelForSession(
    state, ref.engineKey, latestPool, latestAccount, snapshot, model, requireReport, Date.now(),
    { session, allowClosedRevalidation: false },
  );
}

interface SessionModelContext {
  engineKey: string;
  pool: PluginEnginePoolConfig;
  account: PluginEngineAccountConfig;
}

function sameModelCatalog(
  currentCatalog: { key?: string; pending?: unknown[] } | undefined,
  leaseCatalog: { key?: string; pending?: unknown[] } | undefined,
  snapshot: StatusSnapshot | undefined,
): boolean {
  return Boolean(
    leaseCatalog?.key
    && currentCatalog === leaseCatalog
    && snapshot?.status?.state === 'signed-in'
    && !snapshot.failed
    && !needsVerification(snapshot)
    && snapshot.catalogKey === leaseCatalog.key,
  );
}

function matchesLiveSession(
  entry: LiveSessionModelSupport,
  session: PluginEngineSessionLookup,
): boolean {
  const sessionId = session.sessionId || undefined;
  const nativeSessionId = session.nativeSessionId || undefined;
  if (!sessionId && !nativeSessionId) return false;
  if (nativeSessionId && entry.nativeSessionId) {
    if (entry.nativeSessionId !== nativeSessionId) return false;
    return !sessionId || !entry.sessionId || entry.sessionId === sessionId;
  }
  if (nativeSessionId) return Boolean(sessionId && entry.sessionId === sessionId);
  return Boolean(sessionId && entry.sessionId === sessionId);
}

function inspectLiveSessionModelSupport(
  view: AccountViewState,
  engineKey: string,
  accountId: string,
  snapshot: StatusSnapshot | undefined,
  model: string | undefined,
  session?: PluginEngineSessionLookup,
): 'none' | 'supported' | 'unsupported' {
  if (!model || !session || (!session.sessionId && !session.nativeSessionId)) return 'none';
  const key = accountKey(engineKey, accountId);
  const currentCatalog = view.modelCatalogs.get(key);
  let matched = false;
  for (const entry of view.liveModelSupport.values()) {
    if (entry.engineKey !== engineKey || entry.accountId !== accountId || !matchesLiveSession(entry, session)) continue;
    matched = true;
    if (sameModelCatalog(currentCatalog, entry.modelCatalog, snapshot) && entry.supportsModel(model)) {
      return 'supported';
    }
  }
  return matched ? 'unsupported' : 'none';
}

function legacySingleDefaultModels(
  engineKey: string,
  pool: PluginEnginePoolConfig,
  account: PluginEngineAccountConfig,
  snapshot: StatusSnapshot | undefined,
): CachedPluginEngineModel[] {
  return account.id === 'default' && pool.accounts.length === 1 && pool.accounts[0]?.id === 'default'
    && accountSuffix(pool, 'default') === null && signedInFor(snapshot, account)
    ? getCachedPluginHarnessModels(engineKey) : [];
}

function sessionModels(snapshot: StatusSnapshot | undefined, context?: SessionModelContext): CachedPluginEngineModel[] {
  if (!snapshot?.catalogKey || snapshot.failed || snapshot.status?.state !== 'signed-in') return [];
  const cached = getCachedPluginHarnessModels(snapshot.catalogKey);
  return cached.length || !context ? cached : legacySingleDefaultModels(context.engineKey, context.pool, context.account, snapshot);
}

function bindingVerifiedModel(
  snapshot: StatusSnapshot | undefined,
  binding: Pick<PluginEngineBinding, 'verifiedModel' | 'verifiedCatalogKey'> | undefined,
): string | undefined {
  return binding?.verifiedModel && binding.verifiedCatalogKey && snapshot?.catalogKey === binding.verifiedCatalogKey
    ? binding.verifiedModel : undefined;
}

type AccountBlockedBinding = Pick<PluginEngineBinding, 'verifiedModel' | 'verifiedCatalogKey'>
  & Partial<Pick<PluginEngineBinding, 'accountId' | 'provisional'>>;

function failedResumeModelEntry(catalogKey: string, nativeSessionId: string, model: string): string {
  return `${catalogKey}\0${nativeSessionId}\0${model}`;
}

function hasFailedResumeModel(
  view: AccountViewState,
  engineKey: string,
  accountId: string,
  catalogKey: string | undefined,
  nativeSessionId: string | undefined,
  model: string | undefined,
): boolean {
  if (!catalogKey || !nativeSessionId || !model) return false;
  return Boolean(view.failedResumeModels.get(accountKey(engineKey, accountId))?.has(
    failedResumeModelEntry(catalogKey, nativeSessionId, model),
  ));
}

function failedSessionNativeModelValidation(
  view: AccountViewState,
  engineKey: string,
  accountId: string,
  snapshot: StatusSnapshot | undefined,
  nativeSessionId: string | undefined,
  model: string | undefined,
  requireReport: boolean,
): boolean {
  return requireReport
    && snapshot?.status?.models === undefined
    && hasFailedResumeModel(view, engineKey, accountId, snapshot?.catalogKey, nativeSessionId, model);
}

function clearFailedResumeModels(
  state: RuntimeState,
  key: string,
  catalogKey: string | undefined,
  ids: readonly string[],
  model: string | undefined,
): void {
  if (!catalogKey || !model) return;
  const failures = state.failedResumeModels.get(key);
  if (!failures) return;
  for (const id of ids) {
    if (!id.startsWith('native:')) continue;
    failures.delete(failedResumeModelEntry(catalogKey, id.slice('native:'.length), model));
  }
  if (failures.size === 0) state.failedResumeModels.delete(key);
}

function sessionBindingsForAccount(
  engineKey: string,
  accountId: string,
  binding?: AccountBlockedBinding,
  session?: PluginEngineSessionLookup,
): {
  provisional: boolean;
  verifiedBindings: Pick<PluginEngineBinding, 'verifiedModel' | 'verifiedCatalogKey'>[];
} {
  const candidates: Array<Partial<PluginEngineBinding>> = [];
  if (session?.sessionId) {
    const taskBinding = readPluginEngineBinding(engineKey, `task:${session.sessionId}`);
    if (taskBinding) candidates.push(taskBinding);
  }
  if (session?.nativeSessionId) {
    const nativeBinding = readPluginEngineBinding(engineKey, `native:${session.nativeSessionId}`);
    if (nativeBinding) candidates.push(nativeBinding);
  }
  if (binding) candidates.push(binding);
  const matching = candidates.filter(entry => !entry.accountId || entry.accountId === accountId);
  const provisional = matching.some(entry => entry.provisional === true);
  const verifiedBindings = matching.filter(
    (entry): entry is Pick<PluginEngineBinding, 'verifiedModel' | 'verifiedCatalogKey'> =>
      !entry.provisional && Boolean(entry.verifiedModel && entry.verifiedCatalogKey),
  );
  return { provisional, verifiedBindings };
}

function canRevalidateClosedNativeSession(
  view: AccountViewState,
  engineKey: string,
  account: PluginEngineAccountConfig | undefined,
  snapshot: StatusSnapshot | undefined,
  model: string | undefined,
  now: number,
  verifiedBindings: readonly Pick<PluginEngineBinding, 'verifiedCatalogKey'>[],
  nativeSessionId: string | undefined,
  options?: { allowAfterFailure?: boolean },
): boolean {
  if (!account || account.paused || !nativeSessionId || !model || !snapshot) return false;
  if (pluginAccountModelSource(engineKey, model) !== 'reported') return false;
  if (!isStatusFresh(snapshot, now) || !admissibleFor(snapshot, account) || !signedInFor(snapshot, account)) return false;
  if (snapshot.status?.models !== undefined) return false;
  if (verifiedBindings.some(entry => entry.verifiedCatalogKey !== snapshot.catalogKey)) return false;
  return options?.allowAfterFailure === true
    || !hasFailedResumeModel(view, engineKey, account.id, snapshot.catalogKey, nativeSessionId, model);
}

function offersModel(
  snapshot: StatusSnapshot | undefined,
  model: string | undefined,
  requireReport = false,
  now?: number,
  context?: SessionModelContext,
  verifiedModel?: string,
): boolean {
  const models = snapshot?.status?.models;
  if (requireReport) {
    if (!isStatusFresh(snapshot, now ?? Date.now()) || !model) return false;
    if (models !== undefined) return models.includes(model);
    if (verifiedModel === model) return true;
    return sessionModels(snapshot, context).some(entry => entry.id === model);
  }
  return !model || model === PLUGIN_ENGINE_DEFAULT_MODEL || !models || models.includes(model);
}

export function readPluginEngineAccountBlocked(
  engineKey: string,
  accountId: string,
  model: string | undefined,
  binding?: AccountBlockedBinding,
  session?: PluginEngineSessionLookup,
): boolean {
  const state = currentRuntime();
  const account = readPluginEnginePool(engineKey)?.accounts.find(entry => entry.id === accountId)
    ?? (accountId === 'default' ? DEFAULT_PLUGIN_ENGINE_ACCOUNT : undefined);
  return !account || accountBlocked(state, engineKey, account, model, binding, false, session);
}

function modelQuotaView(state: AccountViewState, engineKey: string, accountId: string, model: string | undefined): AccountViewState {
  const key = accountKey(engineKey, accountId);
  const cached = state.usage.get(key);
  const usage = modelQuotaUsage(cached?.usage, model, engineKey);
  return !cached || !usage || usage === cached.usage ? state : { ...state, usage: new Map([[key, { ...cached, usage }]]) };
}

function accountOffersModelForSession(
  view: AccountViewState,
  engineKey: string,
  pool: PluginEnginePoolConfig,
  account: PluginEngineAccountConfig,
  snapshot: StatusSnapshot | undefined,
  model: string | undefined,
  requireReport: boolean,
  now: number,
  options?: {
    binding?: AccountBlockedBinding;
    session?: PluginEngineSessionLookup;
    verifySessionOwnership?: boolean;
    allowClosedRevalidation?: boolean;
  },
): boolean {
  const context: SessionModelContext = { engineKey, pool, account };
  const session = options?.session;
  const liveSupport = inspectLiveSessionModelSupport(view, engineKey, account.id, snapshot, model, session);
  const { provisional, verifiedBindings } = sessionBindingsForAccount(engineKey, account.id, options?.binding, session);
  const matchedVerifiedBinding = verifiedBindings.find(entry => entry.verifiedModel === model) ?? verifiedBindings[0];
  const verifiedModel = liveSupport === 'supported'
    ? model
    : liveSupport === 'none'
      ? bindingVerifiedModel(snapshot, matchedVerifiedBinding)
      : undefined;
  const nativeBinding = session?.nativeSessionId
    ? readPluginEngineBinding(engineKey, `native:${session.nativeSessionId}`)
    : undefined;
  const ownsNativeSession = !options?.verifySessionOwnership
    || (nativeBinding?.accountId
      ?? (session?.nativeSessionId ? (readPluginEngineTaskAccount(engineKey, session.sessionId)?.accountId ?? 'default') : undefined))
      === account.id;
  const failedNativeValidation = liveSupport !== 'supported'
    && ownsNativeSession
    && failedSessionNativeModelValidation(view, engineKey, account.id, snapshot, session?.nativeSessionId, model, requireReport);
  if (failedNativeValidation) return false;
  const canRevalidate = options?.allowClosedRevalidation !== false
    && liveSupport === 'none'
    && requireReport
    && !provisional
    && ownsNativeSession
    && canRevalidateClosedNativeSession(
      view, engineKey, account, snapshot, model, now, verifiedBindings, session?.nativeSessionId,
    );
  return canRevalidate || offersModel(snapshot, model, requireReport, now, context, verifiedModel);
}

function accountBlocked(
  view: AccountViewState,
  engineKey: string,
  account: PluginEngineAccountConfig,
  model: string | undefined,
  binding?: AccountBlockedBinding,
  skipReportedModelCheck = false,
  session?: PluginEngineSessionLookup,
  verifySessionOwnership = false,
): boolean {
  const state = modelQuotaView(view, engineKey, account.id, model);
  if (accountCooling(state, engineKey, account.id, model)) return true;
  const key = accountKey(engineKey, account.id);
  const snapshot = state.status.get(key);
  const now = Date.now();
  const requireReport = !skipReportedModelCheck && pluginAccountModelSource(engineKey, model) === 'reported';
  if (!accountOffersModelForSession(
    view, engineKey, effectivePluginEnginePool(engineKey), account, snapshot, model, requireReport, now,
    { binding, session, verifySessionOwnership },
  )) return true;
  if (snapshot && !snapshot.failed
    && ((!signedInFor(snapshot, account) && !identityUnconfirmed(snapshot, account))
      || needsVerification(snapshot))) return true;
  return pluginUsageState(state.usage.get(key)?.usage, model, now).limited;
}

export async function checkBoundPluginAccountForNetworkRecovery(
  sessionId: string,
  row: { providerId: string | null; sdkSessionId?: string | null; model?: string | null },
  connectivityCheckedAt: number,
): Promise<boolean> {
  const ref = parsePluginEngineProviderId(row.providerId);
  if (!ref || ref.hostProviderId || !pluginEngineHasAccountPool(ref.engineKey)) return true;
  const state = currentRuntime();
  assertOwner(state);
  const task = readPluginEngineBinding(ref.engineKey, `task:${sessionId}`);
  const native = row.sdkSessionId ? readPluginEngineBinding(ref.engineKey, `native:${row.sdkSessionId}`) : undefined;
  const binding = task ?? native;
  if (!binding || (native && native.accountId !== binding.accountId)) return true;
  const pool = effectivePluginEnginePool(ref.engineKey);
  const account = pool.accounts.find(entry => entry.id === binding.accountId);
  if (!account || account.paused || hasActiveLogin(state, ref.engineKey, account.id)
    || ((binding.via ?? pluginEngineProviderId(ref.engineKey)) !== ref.providerId
      && accountSuffix(pool, account.id) !== ref.suffix)) return true;
  const key = accountKey(ref.engineKey, account.id);
  const cached = state.status.get(key);
  if (cached?.status?.state !== 'signed-out' && !cached?.lastKnownSignedOut && !identityUnconfirmed(cached, account)) return true;
  if (accountCooling(state, ref.engineKey, account.id, row.model ?? undefined)
    || pluginUsageState(state.usage.get(key)?.usage, row.model ?? undefined, Date.now(), ref.engineKey).limited) return true;
  const routed = await readModelGroupRoutedAccount(sessionId, ref.providerId);
  assertOwner(state);
  if (routed && routed !== binding.accountId) return true;
  const prior = await (state.statusFlights.get(key) ?? state.status.get(key));
  assertOwner(state);
  const snapshot = prior && prior.requestedAt >= connectivityCheckedAt && isStatusFresh(prior, Date.now())
    ? prior : await readStatus(state, ref, account.id, 'retry');
  assertOwner(state);
  return !snapshot.failed && !identityUnconfirmed(snapshot, account);
}

export async function refreshPluginEngineAccountForSend(engineKey: string, accountId: string, model?: string): Promise<void> {
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(engineKey));
  if (!ref || !isPoolMember(ref.engineKey, accountId)) return;
  const state = currentRuntime();
  recordStatusActivity(state, accountKey(ref.engineKey, accountId));
  const report = readStatus(state, ref, accountId);
  const read = readAccountStatusAndUsage(state, ref, accountId, { statusRead: report }).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([read, new Promise<void>(resolve => { timer = setTimeout(resolve, SELECTION_READ_BUDGET_MS); })]);
    if (pluginAccountModelSource(engineKey, model) === 'reported') await report;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  assertOwner(state);
}

export interface PluginEngineAccountLease {
  accountId: string;
  accountDir: string | undefined;
  pinned: boolean;
  verifyResumedModel?: 'strict' | 'cached';
  recheckDispatch(model: string | undefined): Promise<unknown> | undefined;
  assertDispatchable(model?: string, verifiedModel?: string, nativeSessionId?: string): void;
  observeFailure(error: unknown, model: string | undefined, phase: 'start' | 'run'): boolean;
  bind(keys: string[], via?: string, assertWritable?: () => void, provisional?: boolean, verifiedModel?: string): Promise<void>;
  syncVerifiedModel(keys: string[], verifiedModel?: string): Promise<void>;
  recordResumeModelFailure(nativeSessionId: string, model: string): void;
  setLiveModelSupport(
    session: PluginEngineSessionLookup,
    supportsModel: ((model: string) => boolean) | null,
    supportedModels?: readonly string[],
  ): void;
  reserveForTask(taskId: string): void;
  prepareQuotaDispatch(): void;
  running(active: boolean, model?: string): void;
  updateRunningModel(model: string): void;
  observeModels(models: unknown): void;
  observeQuotaUse(models: readonly string[]): void;
  release(): void;
}

function expirePendingStarts(state: RuntimeState): void {
  const now = Date.now();
  for (const [key, pending] of state.pendingStarts) {
    if (pending.until > now) continue;
    state.running.get(accountKey(key.slice(0, key.indexOf('|')), pending.accountId))?.delete(pending.token);
    state.pendingStarts.delete(key);
  }
}

interface AcquireOptions {
  resuming?: boolean;
  stayOnProvider?: boolean;
  modelSwitch?: boolean;
  routedAccountId?: string;
  exclude?: ReadonlySet<string>;
  reservePercent?: number;
  dryRun?: boolean;
}

interface SelectionMember extends SchedulableMember {
  id: string;
  snapshot?: StatusSnapshot;
  fingerprint?: string;
  eligibleBeforeModel: boolean;
  catalogModelSupported: boolean;
  modelSupported: boolean;
  limited: boolean;
  reserveHold: PoolReserveHold | null;
  rejection: PluginPoolRejection | null;
  retryAt: number | null;
}

function unpinnedSelectionError(candidates: SelectionMember[], now: number): Error {
  const eligible = candidates.filter(member => member.eligibleBeforeModel);
  if (eligible.length && eligible.every(member => !member.modelSupported)) return new PluginEngineAccountModelUnavailableError();
  const reason = candidates[0]?.rejection;
  if (!reason || !candidates.every(member => member.rejection === reason)) return new Error('No subscription account is available');
  const times = candidates.map(member => member.retryAt);
  const retryAt = times.every((at): at is number => at !== null && Number.isSafeInteger(at) && at > now && at <= 8.64e15)
    ? Math.min(...times) : undefined;
  return new Error(pluginPoolUnavailableMessage(reason, retryAt));
}

export async function acquirePluginEngineAccount(
  providerId: string,
  model: string | undefined,
  keys: string[],
  options: AcquireOptions = {},
): Promise<PluginEngineAccountLease | null> {
  const ref = parsePluginEngineProviderId(providerId);
  const { routedAccountId } = options;
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) {
    if (routedAccountId) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The routed plugin account is unavailable');
    return null;
  }
  const state = currentRuntime();
  const { engineKey } = ref;
  const bindings = keys.map(key => readPluginEngineBinding(engineKey, key)).filter(Boolean);
  let binding = bindings[0];
  let inferredDefault = false;
  if (routedAccountId) {
    const nativeKey = options.resuming && keys.find(key => key.startsWith('native:'));
    if (nativeKey && (readPluginEngineBinding(engineKey, nativeKey)?.accountId ?? 'default') !== routedAccountId)
      throw new Error('The task subscription account changed');
    binding = undefined;
  } else if (bindings.some(entry => entry?.accountId !== binding?.accountId)) {
    throw new Error('The task subscription account changed');
  } else if (!binding && options.resuming && keys.some(key => key.startsWith('native:'))) {
    inferredDefault = true;
    binding = { accountId: 'default', via: providerId };
  }
  const pool = effectivePluginEnginePool(engineKey);
  if (binding && (binding.via ?? pluginEngineProviderId(engineKey)) !== providerId
    && pluginEngineProviderId(engineKey, accountSuffix(pool, binding.accountId)) !== providerId) {
    if (options.resuming !== false) throw new Error('The task subscription account changed');
    binding = undefined;
  }
  if (options.stayOnProvider && options.resuming === false && binding
    && accountSuffix(pool, binding.accountId) !== ref.suffix) {
    binding = undefined;
  }
  if (ref.suffix !== null && !pool.providers?.[ref.suffix] && !binding)
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
  const verifiedAccountId = routedAccountId ?? binding?.accountId;
  const verifiedBindings = !options.modelSwitch && verifiedAccountId
    ? bindings.filter((entry): entry is PluginEngineBinding =>
        Boolean(entry && entry.accountId === verifiedAccountId && !entry.provisional && entry.verifiedModel && entry.verifiedCatalogKey))
    : [];
  const verifiedBinding = verifiedBindings.find(entry => entry.verifiedModel === model) ?? verifiedBindings[0];
  const selectionSuffix = binding ? accountSuffix(pool, binding.accountId) : ref.suffix;
  const selectionProvider = pluginEngineProviderId(engineKey, selectionSuffix);
  const boundConfig = binding && pool.accounts.find(account => account.id === binding!.accountId);
  const provisionalTarget = !options.resuming && !routedAccountId && binding?.provisional === true
    ? binding.accountId : undefined;
  if (options.resuming === false && !provisionalTarget && boundConfig && !boundConfig.paused && pluginAccountModelSource(engineKey, model) === 'reported') {
    await readStatus(state, ref, boundConfig.id);
    assertOwner(state);
  }
  const reservePercent = options.reservePercent ?? 0;
  const canReserveRebind = options.resuming === false && !!binding && !provisionalTarget && !routedAccountId && reservePercent > 0;
  const rebind = options.resuming === false && !!binding && !provisionalTarget
    && (!boundConfig || boundConfig.paused || readPluginEngineAccountBlocked(engineKey, binding.accountId, model, verifiedBinding));
  const pinnedTarget = routedAccountId ?? (binding && !rebind && !provisionalTarget ? binding.accountId : undefined);

  const reads = (pinnedTarget && !canReserveRebind
    ? (pool.accounts.some(account => account.id === pinnedTarget) ? [pinnedTarget] : [])
    : providerAccounts(pool, selectionSuffix)
        .filter(account => !account.paused).map(account => account.id));
  const pending = new Set<Promise<unknown>>();
  for (const id of reads) {
    const read = readAccountStatusAndUsage(state, ref, id).then(async () => {
      if (reservePercent > 0 && runtime === state && pluginQuotaUnreadable(state, ref.engineKey, id, Date.now())) {
        await readUsage(state, ref, id, true);
      }
    });
    pending.add(read);
    void read.finally(() => pending.delete(read)).catch(() => {});
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([...pending]),
      new Promise<void>(resolve => { timer = setTimeout(resolve, SELECTION_READ_BUDGET_MS); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (pinnedTarget) {
    const recheck = recheckBoundIdentity(state, ref, pinnedTarget);
    if (recheck) await recheck;
  }

  let weightStep: RouteWeightStep | undefined;
  const select = () => {
    assertOwner(state);
    const latest = effectivePluginEnginePool(engineKey);
    const group = providerAccounts(latest, selectionSuffix);
    expirePendingStarts(state);
    const pendingKey = keys.map(key => `${engineKey}|${key}`).find(key => state.pendingStarts.has(key));
    const reserved = pendingKey ? state.pendingStarts.get(pendingKey) : undefined;
    const now = Date.now();
    const boundHold = canReserveRebind && !rebind && binding
      ? pluginReserveHold(state, engineKey, binding.accountId, model, reservePercent, now) : null;
    if (boundHold === 'quotaUnreadable' && pending.size) return { waitFor: Promise.race(pending) };
    const reserveRebind = boundHold !== null;
    const effectiveRebind = rebind || reserveRebind;
    const effectivePinnedTarget = reserveRebind ? undefined : pinnedTarget;
    const exclude = effectiveRebind && binding
      ? new Set([...(options.exclude ?? []), binding.accountId]) : options.exclude;
    const distinctActiveAccounts = new Set(group.filter(account => !account.paused).map(account => {
      const snap = state.status.get(accountKey(engineKey, account.id));
      return snap?.status?.state === 'signed-in' && snap.status.fingerprint
        ? `fp:${snap.status.fingerprint}` : `id:${account.id}`;
    })).size;
    const requireReportedModel = pluginAccountModelSource(engineKey, model) === 'reported';
    const members = group.map((account): SelectionMember => {
      const key = accountKey(engineKey, account.id);
      const snapshot = state.status.get(key);
      const usage = pluginUsageState(state.usage.get(key)?.usage, model, now, engineKey);
      const loggingIn = [...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === account.id);
      const cooling = !effectivePinnedTarget && distinctActiveAccounts >= 2 ? accountCooling(state, engineKey, account.id, model) : undefined;
      const admissible = admissibleFor(snapshot, account);
      const hold = pluginReserveHold(state, engineKey, account.id, model, reservePercent, now);
      const reserveHold = hold === 'quotaUnreadable' && !admissible ? null : hold;
      const eligibleBeforeModel = !loggingIn && admissible && !usage.limited && !reserveHold && !cooling;
      const modelContext: SessionModelContext = { engineKey, pool: latest, account };
      const catalogModelSupported = offersModel(snapshot, model, requireReportedModel, now, modelContext);
      const verifiedModel = account.id === effectivePinnedTarget ? bindingVerifiedModel(snapshot, verifiedBinding) : undefined;
      const modelSupported = (catalogModelSupported
        || (verifiedModel !== undefined && offersModel(snapshot, model, requireReportedModel, now, modelContext, verifiedModel)))
        && (!options.modelSwitch || (isStatusFresh(snapshot, now) && signedInFor(snapshot, account)));
      let rejection: PluginPoolRejection | null = null;
      let retryAt: number | null = null;
      if (!loggingIn && modelSupported && snapshot?.status && !snapshot.failed) {
        if (!admissible && !cooling && !usage.limited) {
          if (needsVerification(snapshot)) {
            if (signedInFor(snapshot, account)) rejection = 'verification';
          } else if (snapshot.status.state === 'signed-out' || displayIdentity(snapshot.status)) rejection = 'login';
        } else if (admissible && usage.limited && !cooling) {
          rejection = 'quota';
          retryAt = usage.resetAtMs;
        } else if (admissible && cooling && !usage.limited) {
          rejection = 'cooling';
          retryAt = cooling.until;
        }
      }
      const activeRuns = state.running.get(key);
      const reservedSlot = reserved?.accountId === account.id && activeRuns?.has(reserved.token) ? 1 : 0;
      return {
        id: account.id,
        key: account.id,
        snapshot,
        eligibleBeforeModel,
        catalogModelSupported,
        modelSupported,
        rejection,
        retryAt,
        ...(snapshot?.status?.state === 'signed-in' && snapshot.status.fingerprint ? { fingerprint: snapshot.status.fingerprint } : {}),
        limited: usage.limited,
        reserveHold,
        usable: eligibleBeforeModel && modelSupported,
        paused: account.paused,
        running: Math.max(0, (activeRuns?.size ?? 0) - reservedSlot),
        limit: effectiveConcurrencyLimit(account),
        weight: account.weight,
        urgency: usage.urgency,
        fiveHourTight: usage.fiveHourTight,
        fiveHourLeft: usage.fiveHourLeft,
        ...(usage.minWindowLeft !== undefined ? { minWindowLeft: usage.minWindowLeft } : {}),
        headroom: usage.headroom,
      };
    });
    const representatives = new Map<string, (typeof members)[number]>();
    const priorityTarget = effectivePinnedTarget ?? provisionalTarget;
    const priorityMember = priorityTarget
      ? members.find(member => member.id === priorityTarget && member.fingerprint && member.usable && !member.paused && !exclude?.has(member.id))
      : undefined;
    if (priorityMember?.fingerprint) representatives.set(priorityMember.fingerprint, priorityMember);
    for (const member of members) {
      if (member.fingerprint && member.usable && !member.paused && !exclude?.has(member.id) && !representatives.has(member.fingerprint))
        representatives.set(member.fingerprint, member);
    }
    for (const member of members) {
      const primary = member.fingerprint ? representatives.get(member.fingerprint) : undefined;
      if (!primary || primary === member) continue;
      member.usable = false;
      primary.running += member.running;
      if (!member.paused) primary.limit = Math.min(primary.limit, member.limit);
    }
    const strategy = providerStrategy(latest, selectionSuffix);
    const preferred = provisionalTarget && !exclude?.has(provisionalTarget)
      ? members.find(entry => entry.id === provisionalTarget && entry.usable && !entry.paused && entry.running < entry.limit)
      : undefined;
    const picked = effectivePinnedTarget === undefined && !preferred ? pickRouteMember(members, strategy, {
      exclude, lastPicked: state.lastPicked.get(selectionProvider),
      weightCounters: state.weightCounters.get(selectionProvider),
    }) : null;
    weightStep = picked?.weightStep;
    let choice = effectivePinnedTarget ?? preferred?.id ?? picked?.key ?? null;
    if (!choice && pending.size) return { waitFor: Promise.race(pending) };
    let pinned = effectivePinnedTarget !== undefined;
    if (!choice && rebind && !reserveRebind && binding && boundConfig && !boundConfig.paused) {
      choice = binding.accountId;
      pinned = true;
    }
    const member = members.find(entry => entry.id === choice);
    const capacity = member?.fingerprint ? representatives.get(member.fingerprint) ?? member : member;
    if (reserved && capacity && capacity.running >= capacity.limit)
      throw new Error(PLUGIN_ENGINE_ACCOUNTS_FULL_ERROR);
    if (!choice && routeMembersFull(members, { exclude })) throw new Error(PLUGIN_ENGINE_ACCOUNTS_FULL_ERROR);
    if (!choice || !member) {
      if (!pinned) {
        const candidates = members.filter(entry => !entry.paused && !exclude?.has(entry.id));
        const holds = [boundHold, ...candidates.map(entry => entry.reserveHold)].filter(hold => hold !== null);
        if (holds.length) throw poolReserveHoldError(holds);
        const displayed = new Set(displayedPluginEngineAccounts(state, engineKey, group, selectionSuffix).map(account => account.id));
        const visible = candidates.filter(entry => displayed.has(entry.id));
        throw unpinnedSelectionError(visible.some(entry => entry.rejection !== 'quota') ? visible : candidates, now);
      }
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    }
    let verifyResumedModel: 'strict' | 'cached' | undefined;
    if (pinned) {
      const account = group.find(entry => entry.id === choice)
        ?? latest.accounts.find(entry => entry.id === choice);
      const sessionId = keys.find(entry => entry.startsWith('task:'))?.slice('task:'.length);
      const nativeSessionId = keys.find(entry => entry.startsWith('native:'))?.slice('native:'.length);
      const failedNativeValidation = failedSessionNativeModelValidation(
        state, engineKey, choice, member.snapshot, nativeSessionId, model, requireReportedModel,
      );
      if (effectivePinnedTarget && requireReportedModel && account && !account.paused && (!member.modelSupported || failedNativeValidation)) {
        const report = state.statusFlights.get(accountKey(engineKey, effectivePinnedTarget));
        if (report) return { waitFor: report };
      }
      const canRevalidateResume = !!options.resuming && (!member.modelSupported || failedNativeValidation) && !bindings.some(entry => entry?.provisional)
        && canRevalidateClosedNativeSession(
          state, engineKey, account, member.snapshot, model, now, verifiedBindings, nativeSessionId,
          { allowAfterFailure: true },
        );
      if (!account
        || (requireReportedModel && (((!member.modelSupported || failedNativeValidation) && !canRevalidateResume) || account.paused || !admissibleFor(member.snapshot, account)))
        || (options.stayOnProvider && (account.paused || accountSuffix(latest, choice) !== ref.suffix || !offersModel(member.snapshot, model)))
        || (routedAccountId && (account.paused || !offersModel(member.snapshot, model)
          || accountBlocked(
            state, engineKey, account, model,
            choice === effectivePinnedTarget ? verifiedBinding : undefined,
            canRevalidateResume,
            sessionId || nativeSessionId ? { sessionId, nativeSessionId } : undefined,
          ))))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if ([...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === choice))
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      assertBoundIdentity(member.snapshot, account);
      if (options.stayOnProvider && member.snapshot && !member.snapshot.failed && needsVerification(member.snapshot))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (member.reserveHold === 'quotaUnreadable' && pending.size) return { waitFor: Promise.race(pending) };
      if (member.reserveHold) throw poolReserveHoldError([member.reserveHold]);
      if (options.stayOnProvider && member.limited) {
        const usage = pluginUsageState(state.usage.get(accountKey(engineKey, choice))?.usage, model, now, engineKey);
        throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset'
          + (usage.resetAtMs && Number.isFinite(usage.resetAtMs) && usage.resetAtMs > now ? `\nresetAtMs=${usage.resetAtMs}` : ''));
      }
      if (options.resuming && requireReportedModel) {
        verifyResumedModel = member.catalogModelSupported && !failedNativeValidation ? 'cached' : 'strict';
      }
    } else if (!member.usable || member.paused) {
      throw new Error('No subscription account is available');
    }
    return { selected: choice, pinned, verifyResumedModel, reserved, pendingKey };
  };
  let selection = select();
  while ('waitFor' in selection) {
    await selection.waitFor;
    selection = select();
  }
  if (options.dryRun) return null;
  const { selected, pinned, verifyResumedModel, reserved, pendingKey } = selection;
  const token = randomUUID();
  const key = accountKey(engineKey, selected);
  const active = state.running.get(key) ?? new Map<string, QuotaDispatch | undefined>();
  state.running.set(key, active);
  if (reserved && pendingKey) {
    state.running.get(accountKey(engineKey, reserved.accountId))?.delete(reserved.token);
    state.pendingStarts.delete(pendingKey);
  }
  active.set(token, undefined);
  recordStatusActivity(state, key);
  state.lastPicked.set(selectionProvider, selected);
  if (weightStep?.pickedKey === selected)
    state.weightCounters.set(selectionProvider, applyRouteWeightStep(state.weightCounters.get(selectionProvider), weightStep));
  changed(engineKey, 'load');
  let released = false;
  let handedOff = false;
  const assertCurrent = () => {
    assertOwner(state);
    if (!effectivePluginEnginePool(engineKey).accounts.some(account => account.id === selected))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected');
  };
  const accountDir = dirOf(ref, selected);
  const initial = state.status.get(key);
  let quotaLogin = initial?.quotaLogin;
  let modelCatalog = state.modelCatalogs.get(key);
  if (!modelCatalog && selected === 'default' && !initial?.lastKnownSignedOut && (!initial || initial.failed)) {
    modelCatalog = {};
    state.modelCatalogs.set(key, modelCatalog);
  }
  const setRunning = (value: boolean, currentModel?: string) => {
    if (released) return;
    const was = active.has(token);
    const before = active.get(token);
    if (!value) active.delete(token);
    else if (currentModel === undefined) {
      if (!was) {
        active.set(token, undefined);
        recordStatusActivity(state, key);
      }
    } else {
      if (!before || before.model !== concretePluginQuotaModel(currentModel)) {
        const model = concretePluginQuotaModel(currentModel);
        active.set(token, { login: quotaLogin, model });
        recordStatusActivity(state, key);
      }
    }
    if (was !== active.has(token)) changed(engineKey, 'load');
    else if (before !== active.get(token) && runtime === state && !isAppSessionBoundaryPending())
      quotaModelsChanged();
  };
  const verifiedBindingFor = (verifiedModel?: string): { model: string; catalogKey: string } | undefined => {
    if (!verifiedModel || pluginAccountModelSource(engineKey, verifiedModel) !== 'reported') return undefined;
    const snapshot = state.status.get(key);
    if (snapshot?.status?.models !== undefined || !sameModelCatalog(state.modelCatalogs.get(key), modelCatalog, snapshot)) return undefined;
    return { model: verifiedModel, catalogKey: modelCatalog!.key! };
  };
  const recordResumeModelFailure = (nativeSessionId: string, failedModel: string) => {
    if (released || !nativeSessionId || !failedModel || runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
    if (pluginAccountModelSource(engineKey, failedModel) !== 'reported') return;
    const latestPool = effectivePluginEnginePool(engineKey);
    const account = latestPool.accounts.find(entry => entry.id === selected);
    const snapshot = state.status.get(key);
    if (!account || account.paused || !snapshot?.catalogKey || snapshot.status?.models !== undefined
      || !admissibleFor(snapshot, account) || !signedInFor(snapshot, account)
      || !sameModelCatalog(state.modelCatalogs.get(key), modelCatalog, snapshot)) return;
    const failures = state.failedResumeModels.get(key) ?? new Set<string>();
    const entry = failedResumeModelEntry(snapshot.catalogKey, nativeSessionId, failedModel);
    failures.delete(entry);
    failures.add(entry);
    while (failures.size > MAX_FAILED_RESUME_MODELS_PER_ACCOUNT) {
      const oldest = failures.values().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
    state.failedResumeModels.set(key, failures);
  };
  return {
    accountId: selected,
    accountDir,
    pinned,
    ...(verifyResumedModel ? { verifyResumedModel } : {}),
    observeModels(models) {
      if (released || runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
      const snapshot = state.status.get(key);
      if (!modelCatalog || state.modelCatalogs.get(key) !== modelCatalog) return;
      if (!modelCatalog.key) {
        modelCatalog.pending = Array.isArray(models) ? [...models] : [];
        if (effectivePluginEnginePool(engineKey).accounts.length === 1) rememberPluginHarnessModels(engineKey, models);
        return;
      }
      if (snapshot?.status?.state !== 'signed-in' || needsVerification(snapshot)) return;
      rememberPluginHarnessModels(engineKey, []);
      rememberPluginHarnessModels(modelCatalog.key, models);
    },
    recheckDispatch(dispatchModel) {
      const identity = recheckBoundIdentity(state, ref, selected);
      if (identity) return identity;
      if (pluginAccountModelSource(engineKey, dispatchModel) !== 'reported' || isStatusFresh(state.status.get(key), Date.now())) return;
      assertCurrent();
      return readStatus(state, ref, selected);
    },
    assertDispatchable(dispatchModel = model, verifiedModel?: string, nativeSessionId?: string) {
      assertOwner(state);
      const latestPool = effectivePluginEnginePool(engineKey);
      const account = latestPool.accounts.find(entry => entry.id === selected);
      if (options.stayOnProvider && (!account || account.paused || accountSuffix(latestPool, selected) !== ref.suffix))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (!account) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected');
      if (account.paused) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
      if ([...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === selected))
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      const snapshot = state.status.get(key);
      if (account.reloginIdentity) assertBoundIdentity(snapshot, account);
      const requireReport = pluginAccountModelSource(engineKey, dispatchModel) === 'reported';
      const sameCatalog = sameModelCatalog(state.modelCatalogs.get(key), modelCatalog, snapshot);
      const context: SessionModelContext = { engineKey, pool: latestPool, account };
      const failedNativeValidation = !(sameCatalog && verifiedModel === dispatchModel)
        && failedSessionNativeModelValidation(state, engineKey, selected, snapshot, nativeSessionId, dispatchModel, requireReport);
      const modelOffered = !failedNativeValidation
        && offersModel(snapshot, dispatchModel, requireReport, undefined, context, sameCatalog ? verifiedModel : undefined);
      if ((requireReport || (options.stayOnProvider && snapshot && !snapshot.failed))
        && (!modelOffered || needsVerification(snapshot) || (requireReport && !signedInFor(snapshot, account)))) {
        if (requireReport && !modelOffered && dispatchModel && nativeSessionId) {
          recordResumeModelFailure(nativeSessionId, dispatchModel);
        }
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      }
    },
    observeFailure(error, failedModel, phase) {
      try { assertCurrent(); } catch { return false; }
      const signals = providerGroupFailureSignals(pluginEngineFailureCause(error));
      const decision = decideProviderGroupFailure(signals, phase);
      if (decision.action !== 'switch') return false;
      if (!decision.cool) return true;
      const now = Date.now();
      const usageLimit = decision.cause === 'usage-limit';
      const resetAt = usageLimit ? readTurnUsageResetAt(signals, now) : null;
      const reportedModel = (signals as { model?: unknown }).model;
      const scope = usageLimit
        ? coolingScope(typeof reportedModel === 'string' && reportedModel.length > 0 ? reportedModel : failedModel)
        : '';
      const until = !usageLimit
        ? now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS
        : resetAt !== null && resetAt > now ? resetAt : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
      const scopes = currentCooling(state.cooling.get(key), now);
      const siblings = sharedGeminiCoolingScopes(engineKey, state.usage.get(key)?.usage, scope, resetAt, now);
      const affected = new Set([scope]);
      if (siblings.length && new Set([...Object.keys(scopes), scope, ...siblings]).size <= PROVIDER_GROUP_COOLING_SCOPE_CAP) {
        for (const sibling of siblings) affected.add(sibling);
      }
      for (const affectedScope of affected) {
        const previous = scopes[affectedScope] ?? 0;
        delete scopes[affectedScope];
        scopes[affectedScope] = Math.max(previous, until);
      }
      const trimmed = Object.fromEntries(Object.entries(scopes).slice(-PROVIDER_GROUP_COOLING_SCOPE_CAP));
      state.cooling.set(key, trimmed);
      const prevRecorded = state.coolingRecordedAt.get(key) ?? {};
      const nextRecorded: Record<string, number> = {};
      for (const keptScope of Object.keys(trimmed)) {
        if (affected.has(keptScope)) nextRecorded[keptScope] = now;
        else if (prevRecorded[keptScope] !== undefined) nextRecorded[keptScope] = prevRecorded[keptScope];
      }
      state.coolingRecordedAt.set(key, nextRecorded);
      persistCooling(state, engineKey, selected);
      if (decision.cause === 'auth') {
        const quotaLogin = state.status.get(key)?.quotaLogin;
        if (quotaLogin) state.status.set(key, { status: null, failed: true, at: 0, requestedAt: now, quotaLogin });
        else state.status.delete(key);
        state.modelCatalogs.delete(key);
        state.failedResumeModels.delete(key);
        forgetPluginAccountModels(key);
        if (selected === 'default') rememberPluginHarnessModels(engineKey, []);
      }
      if (usageLimit) {
        invalidatePluginHarnessUsage(engineKey, accountDir);
        void refreshAccountUsage(state, ref, selected);
      }
      changed(engineKey);
      return true;
    },
    async bind(ids, via = providerId, assertWritable, provisional = false, verifiedModel?: string) {
      assertCurrent();
      const verified = provisional ? undefined : verifiedBindingFor(verifiedModel);
      await writePluginEngineBindings(
        engineKey,
        ids,
        inferredDefault ? { inferredAccountId: selected } : selected,
        via,
        {
          assertCurrent: assertWritable,
          ...(provisional ? { provisional: true as const } : {}),
          ...(verified ? { verified } : {}),
        },
      );
      if (verified) clearFailedResumeModels(state, key, verified.catalogKey, ids, verified.model);
      assertCurrent();
    },
    async syncVerifiedModel(ids, verifiedModel?: string) {
      if (released || runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
      assertCurrent();
      const verified = verifiedBindingFor(verifiedModel);
      await updatePluginEngineBindingVerifiedModel(engineKey, ids, selected, verified, assertCurrent);
      if (verified) clearFailedResumeModels(state, key, verified.catalogKey, ids, verified.model);
      changed(engineKey, 'load');
    },
    recordResumeModelFailure,
    setLiveModelSupport(session, supportsModel, supportedModels) {
      if (!supportsModel || released) {
        if (state.liveModelSupport.delete(token)) changed(engineKey, 'load');
        return;
      }
      if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
      const sessionId = session.sessionId || undefined;
      const nativeSessionId = session.nativeSessionId || undefined;
      if (!sessionId && !nativeSessionId) {
        if (state.liveModelSupport.delete(token)) changed(engineKey, 'load');
        return;
      }
      const before = state.liveModelSupport.get(token);
      const nextModels = [...new Set(supportedModels ?? [])].sort();
      const prevModels = before?.supportedModels ?? [];
      state.liveModelSupport.set(token, {
        engineKey,
        accountId: selected,
        modelCatalog,
        sessionId,
        nativeSessionId,
        supportsModel,
        supportedModels: nextModels,
      });
      if (nativeSessionId && nextModels.length) {
        const snapshot = state.status.get(key);
        if (sameModelCatalog(state.modelCatalogs.get(key), modelCatalog, snapshot)) {
          for (const supportedModel of nextModels) {
            clearFailedResumeModels(state, key, snapshot?.catalogKey, [`native:${nativeSessionId}`], supportedModel);
          }
        }
      }
      if (!before || prevModels.length !== nextModels.length || prevModels.some((id, index) => id !== nextModels[index])) {
        changed(engineKey, 'load');
      }
    },
    reserveForTask(taskId) {
      assertCurrent();
      if (released || readPluginEngineBinding(engineKey, `task:${taskId}`)?.accountId !== selected)
        throw new Error('Cannot transfer the subscription account reservation');
      const taskKey = `${engineKey}|task:${taskId}`;
      const previous = state.pendingStarts.get(taskKey);
      if (previous) state.running.get(accountKey(engineKey, previous.accountId))?.delete(previous.token);
      active.set(token, undefined);
      state.pendingStarts.set(taskKey, { accountId: selected, token, until: Date.now() + PROVIDER_GROUP_LOCAL_PROVISIONAL_MS });
      handedOff = true;
    },
    prepareQuotaDispatch() {
      if (released || active.get(token) !== undefined) return;
      const snapshot = state.status.get(key);
      if (snapshot && !snapshot.failed && snapshot.quotaLogin && snapshot.quotaLogin.identity === quotaLogin?.identity) {
        quotaLogin = snapshot.quotaLogin;
      }
    },
    running: setRunning,
    updateRunningModel(model) {
      if (active.get(token) !== undefined) setRunning(true, model);
    },
    observeQuotaUse(models) {
      if (released || !quotaLogin || runtime !== state || isAppSessionBoundaryPending()
        || quotaLogin !== state.status.get(key)?.quotaLogin) return;
      recordStatusActivity(state, key);
      const at = Date.now();
      const before = localQuotaModels(state, key, at);
      quotaLogin.recent = models.length ? { models, at } : undefined;
      const after = localQuotaModels(state, key, at);
      if (before.length !== after.length || before.some(model => !after.includes(model)))
        quotaModelsChanged();
    },
    release() {
      released = true;
      const hadLiveSupport = state.liveModelSupport.delete(token);
      const removedActive = !handedOff && active.delete(token);
      if (removedActive || hadLiveSupport) changed(engineKey, 'load');
    },
  };
}

export function pluginEngineFailureCause(error: unknown): unknown {
  let current: unknown = error;
  const visited = new Set<unknown>();
  for (let depth = 0; depth < 4 && current instanceof Error && !visited.has(current); depth += 1) {
    visited.add(current);
    const signals = (current as { signals?: unknown }).signals;
    if (signals && typeof signals === 'object') return { message: current.message, ...(signals as object) };
    if (current.name === 'AcpActionRequiredError' || (current as { reason?: unknown }).reason === ACP_ACTION_REQUIRED_REASON) {
      return { message: current.message, reason: ACP_ACTION_REQUIRED_REASON };
    }
    if (current.name === 'AcpAuthRequiredError') return { message: current.message, reason: 'acp-auth-required' };
    const cause = (current as { cause?: unknown }).cause;
    if (!(cause instanceof Error)) break;
    current = cause;
  }
  return error;
}

export async function canSwitchPluginEngineAccount(
  providerId: string,
  sessionId: string,
  model: string | undefined,
  options: { nativeSessionId?: string; accountId?: string } = {},
): Promise<boolean> {
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return false;
  const binding = options.accountId
    ? { accountId: options.accountId }
    : readPluginEngineTaskAccount(ref.engineKey, sessionId, options.nativeSessionId)
      ?? (options.nativeSessionId ? { accountId: 'default' } : undefined);
  if (!binding) return false;
  const pool = effectivePluginEnginePool(ref.engineKey);
  const inPool = pool.accounts.some(account => account.id === binding.accountId);
  const targetSuffix = inPool ? accountSuffix(pool, binding.accountId) : ref.suffix;
  const minimum = inPool ? 2 : 1;
  if (providerAccounts(pool, targetSuffix).length < minimum) return false;
  try {
    await acquirePluginEngineAccount(pluginEngineProviderId(ref.engineKey, targetSuffix),
      model, [], { resuming: false, dryRun: true, exclude: new Set([binding.accountId]) });
    return true;
  } catch {
    return false;
  }
}

export async function readPluginEngineAccountReserveHold(
  engineKey: string, accountId: string, model: string | undefined, reservePercent: number,
): Promise<PoolReserveHold | null> {
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(engineKey));
  if (reservePercent <= 0 || !ref) return null;
  const state = currentRuntime();
  assertOwner(state);
  await readReserveUsage(state, ref, accountId, reservePercent).catch(() => undefined);
  assertOwner(state);
  return pluginReserveHold(state, engineKey, accountId, model, reservePercent, Date.now());
}

export async function readBoundPluginEngineBelowReserve(
  ...args: Parameters<typeof readBoundPluginEngineReserveHold>
): Promise<boolean | undefined> {
  const hold = await readBoundPluginEngineReserveHold(...args);
  return hold === undefined ? undefined : hold !== false;
}

export async function readBoundPluginEngineReserveHold(
  providerId: string,
  sessionId: string,
  model: string | undefined,
  reservePercent: number,
  nativeSessionId?: string | null,
): Promise<PoolReserveHold | false | undefined> {
  if (reservePercent <= 0) return false;
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref || ref.hostProviderId) return undefined;
  const state = currentRuntime();
  assertOwner(state);
  const accountId = pluginEngineHasAccountPool(ref.engineKey)
    ? (readPluginEngineTaskAccount(ref.engineKey, sessionId, nativeSessionId ?? undefined)?.accountId
      ?? (nativeSessionId ? 'default' : undefined))
    : 'default';
  if (!accountId) return undefined;
  const hold = await readPluginEngineAccountReserveHold(ref.engineKey, accountId, model, reservePercent);
  if (hold) return hold;
  const usage = pluginReserveUsageState(state, ref.engineKey, accountId, model, Date.now());
  return usage.minWindowLeft != null ? false : undefined;
}

export async function canSwitchHostedPluginEngineAccount(
  providerId: string,
  sessionId: string,
  model: string | undefined,
  nativeSessionId?: string,
  reservePercent?: number,
): Promise<boolean> {
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref || ref.suffix !== null || !pluginEngineHasAccountPool(ref.engineKey)) return false;
  const binding = readPluginEngineTaskAccount(ref.engineKey, sessionId, nativeSessionId)
    ?? (nativeSessionId ? { accountId: 'default' } : undefined);
  if (!binding) return false;
  const pool = effectivePluginEnginePool(ref.engineKey);
  const published = providerAccounts(pool, ref.suffix);
  const inPublished = published.some(account => account.id === binding.accountId);
  const minimum = inPublished ? 2 : 1;
  if (published.length < minimum) return false;
  try {
    await acquirePluginEngineAccount(ref.providerId, model, [], {
      resuming: false,
      dryRun: true,
      exclude: new Set([binding.accountId]),
      ...(reservePercent ? { reservePercent } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

export async function readPluginEngineSessionAccount(
  providerId: string,
  keys: { sessionId?: string; nativeSessionId?: string; model?: string },
  options: {
    remote?: boolean;
    ownComputer?: boolean;
    isRemoteOffered?: (providerId: string, model: string | undefined) => boolean;
  } = {},
): Promise<PluginEngineSessionAccountView> {
  const switchDeadline = performance.now() + SELECTION_READ_BUDGET_MS;
  const state = currentRuntime();
  assertOwner(state);
  if (options.remote && !options.ownComputer) return { providerId, state: 'unavailable' };
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return { providerId, state: 'legacy' };
  const remoteRouteAdmits = () => {
    if (!options.remote) return true;
    if (!options.ownComputer || ref.suffix !== null || !options.isRemoteOffered) return false;
    return options.isRemoteOffered(ref.providerId, keys.model);
  };
  if (!remoteRouteAdmits()) return { providerId, state: 'unavailable' };
  const resolveBinding = () =>
    readPluginEngineTaskAccount(ref.engineKey, keys.sessionId, keys.nativeSessionId)
      ?? (keys.nativeSessionId ? { accountId: 'default' } : undefined);
  const binding = resolveBinding();
  if (!binding) return { providerId, state: 'unassigned' };

  const targetSuffixFor = (pool: PluginEnginePoolConfig, accountId: string) =>
    pool.accounts.some(account => account.id === accountId) ? accountSuffix(pool, accountId) : ref.suffix;

  const canReplace = async (accountId: string): Promise<boolean> => {
    const latestPool = effectivePluginEnginePool(ref.engineKey);
    const targetSuffix = targetSuffixFor(latestPool, accountId);
    if (options.remote && targetSuffix !== ref.suffix) return false;
    const targetAccounts = providerAccounts(latestPool, targetSuffix);
    const minimum = targetAccounts.some(account => account.id === accountId) ? 2 : 1;
    if (targetAccounts.length < minimum || !remoteRouteAdmits()) return false;
    const budget = switchDeadline - performance.now();
    if (budget <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const available = await Promise.race([
        acquirePluginEngineAccount(pluginEngineProviderId(ref.engineKey, targetSuffix), keys.model, [], {
          resuming: false, dryRun: true, exclude: new Set([accountId]),
        }).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), budget); }),
      ]);
      return available && remoteRouteAdmits();
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      assertOwner(state);
    }
  };

  const initialPool = effectivePluginEnginePool(ref.engineKey);
  const initialAccount = initialPool.accounts.find(entry => entry.id === binding.accountId);
  if (!initialAccount) {
    const switchAvailable = await canReplace(binding.accountId);
    if (!remoteRouteAdmits() || resolveBinding()?.accountId !== binding.accountId) {
      return { providerId, state: 'unavailable' };
    }
    return { providerId, state: 'unavailable', switchAvailable };
  }

  const targetSuffix = targetSuffixFor(initialPool, initialAccount.id);
  const hasOtherCandidate = providerAccounts(initialPool, targetSuffix).some(entry => entry.id !== initialAccount.id);
  if (!initialAccount.paused && hasOtherCandidate) {
    const budget = switchDeadline - performance.now();
    if (budget > 0) {
      const read = readAccountStatusAndUsage(state, ref, initialAccount.id).catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([read, new Promise<void>(resolve => { timer = setTimeout(resolve, budget); })]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      assertOwner(state);
    }
  }
  if (!remoteRouteAdmits() || resolveBinding()?.accountId !== initialAccount.id) {
    return { providerId, state: 'unavailable' };
  }

  const latestPool = effectivePluginEnginePool(ref.engineKey);
  const latestAccount = latestPool.accounts.find(entry => entry.id === initialAccount.id);
  if (!latestAccount) {
    const switchAvailable = await canReplace(initialAccount.id);
    if (!remoteRouteAdmits() || resolveBinding()?.accountId !== initialAccount.id) {
      return { providerId, state: 'unavailable' };
    }
    return { providerId, state: 'unavailable', switchAvailable };
  }

  const latestBinding = resolveBinding();
  const blocked = !latestAccount.paused && readPluginEngineAccountBlocked(ref.engineKey, latestAccount.id, keys.model, latestBinding, keys);
  const switchAvailable = (blocked || latestAccount.paused) ? await canReplace(latestAccount.id) : undefined;
  const finalPool = effectivePluginEnginePool(ref.engineKey);
  const finalAccount = finalPool.accounts.find(entry => entry.id === latestAccount.id);
  if (!remoteRouteAdmits() || !finalAccount || resolveBinding()?.accountId !== latestAccount.id) {
    return { providerId, state: 'unavailable' };
  }
  const suffix = accountSuffix(finalPool, finalAccount.id);
  const siblings = displayedPluginEngineAccounts(state, ref.engineKey,
    providerAccounts(finalPool, suffix), suffix, finalAccount.id);
  const index = siblings.findIndex(entry => entry.id === finalAccount.id);
  return {
    providerId,
    state: 'bound',
    account: {
      isDefault: finalAccount.id === 'default',
      number: index >= 0 ? index + 1 : 1,
      paused: finalAccount.paused,
      status: accountStatus(state, ref.engineKey, finalAccount),
      ...(blocked ? { blocked: true as const, switchAvailable } : finalAccount.paused ? { switchAvailable } : {}),
    },
  };
}

export interface RemotePluginEngineAccountState {
  number: number;
  disabled: boolean;
  blocked: boolean;
  available: boolean;
}

export async function readRemotePluginEngineAccount(
  row: {
    status?: string;
    providerId?: string | null;
    agentKind?: string | null;
    sdkSessionId?: string | null;
    agentDeviceId?: string | null;
    remoteHostId?: string | null;
    model?: string | null;
  },
  invokeRemote: RemoteSubscriptionInvoke,
): Promise<RemotePluginEngineAccountState | null> {
  if (row.status === 'deleted' || row.remoteHostId || !row.agentDeviceId
    || isProviderShareAgentDeviceId(row.agentDeviceId) || row.agentKind !== 'acp'
    || !row.sdkSessionId || !isPluginEngineProviderIdShape(row.providerId)) {
    return null;
  }
  const state = currentRuntime();
  const preSend = () => assertOwner(state);
  const read = readAccountBeforeSend(invokeRemote, state);
  const reply = await read(row.agentDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{
    action: 'session',
    providerId: row.providerId,
    nativeSessionId: row.sdkSessionId,
    ...(row.model ? { model: row.model } : {}),
  }], { preSend });
  assertOwner(state);
  const view = reply.ok ? parsePluginEngineSessionAccountView(reply.result, row.providerId) : null;
  if (!view) return null;
  if (view.state === 'unavailable' && typeof view.switchAvailable === 'boolean') {
    return { number: 0, disabled: true, blocked: false, available: view.switchAvailable };
  }
  if (view.state !== 'bound') return null;
  const paused = view.account.paused;
  const blocked = view.account.blocked === true;
  return {
    number: view.account.number,
    disabled: paused,
    blocked,
    available: (paused || blocked) && view.account.switchAvailable === true,
  };
}

export function readPluginEngineTaskAccount(engineKey: string, sessionId: string | undefined, nativeSessionId?: string) {
  const keys = [sessionId ? `task:${sessionId}` : '', nativeSessionId ? `native:${nativeSessionId}` : ''].filter(Boolean);
  for (const key of keys) {
    const binding = readPluginEngineBinding(engineKey, key);
    if (binding) return binding;
  }
  return undefined;
}

export async function readPluginEngineTaskUsage(
  key: string,
  sessionId: string,
  options: { fallbackToOriginal?: boolean; staleWhileRevalidate?: boolean; forceRefresh?: boolean } = {},
): Promise<GhostHarnessUsage | null> {
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(key));
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return null;
  const binding = readPluginEngineTaskAccount(ref.engineKey, sessionId);
  const swr = (options.staleWhileRevalidate ?? options.fallbackToOriginal === true) && options.forceRefresh !== true;
  if (!binding) {
    return options.fallbackToOriginal
      ? readPluginHarnessUsage(ref.engineKey, undefined, {
          ...(swr ? { staleWhileRevalidate: true } : {}),
          ...(options.forceRefresh === true ? { force: true } : {}),
        })
      : null;
  }
  if (!isPoolMember(ref.engineKey, binding.accountId)) return null;
  const state = currentRuntime();
  const keyForAccount = accountKey(ref.engineKey, binding.accountId);
  const treatAsActive = !options.fallbackToOriginal
    && isAntigravityProviderId(pluginEngineProviderId(ref.engineKey))
    && hasDispatchedCurrentLogin(state, keyForAccount);
  if (swr) {
    const cached = state.usage.get(keyForAccount);
    if (cached && !cached.timedOut && !cached.hydrated) {
      if (!isUsageFresh(cached, Date.now())) {
        void readAccountStatusAndUsage(state, ref, binding.accountId, { treatAsActive }).catch(() => undefined);
      }
      assertOwner(state);
      return cached.usage;
    }
  }
  const outcome = await readAccountStatusAndUsage(state, ref, binding.accountId, {
    usageForce: options.forceRefresh === true,
    treatAsActive,
  });
  assertOwner(state);
  return options.fallbackToOriginal !== true && outcome.failed && outcome.usage
    ? { ...outcome.usage, readFailed: true }
    : outcome.usage;
}

interface PluginEnginePoolAccountUsage {
  usage: GhostHarnessUsage | null;
  routing?: { admissible: boolean; supportedModels?: string[]; coolingScopes: Record<string, number> };
}

async function readCachedUsage(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
): Promise<GhostHarnessUsage | null> {
  if (!liveEngine(ref.engineKey)?.reportsUsage) return null;
  const key = accountKey(ref.engineKey, accountId);
  const status = state.status.get(key);
  if (blocksUsageFor(status, ref.engineKey, accountId)) return null;
  const cached = state.usage.get(key);
  if (cached) return cached.usage;
  if (canReadPersistedUsageSnapshots() && !state.usageSkipHydration.has(key)) {
    const persistKey = usagePersistenceKey('plugin-pool-usage', [ref.engineKey, accountId]);
    const persisted = await readPersistedUsageSnapshot<GhostHarnessUsage>(persistKey, {
      validate: (value) => parseGhostHarnessUsage(value) ?? null,
    });
    if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return null;
    const latest = state.usage.get(key);
    if (latest) return blocksUsageFor(state.status.get(key), ref.engineKey, accountId) ? null : latest.usage;
    if (persisted && !state.usageSkipHydration.has(key) && !blocksUsageFor(state.status.get(key), ref.engineKey, accountId)) {
      state.usage.set(key, { usage: persisted.data, at: persisted.savedAt, timedOut: false, hydrated: true });
      return persisted.data;
    }
  }
  const harnessCached = await readPluginHarnessUsage(ref.engineKey, dirOf(ref, accountId), { cacheOnly: true }).catch(() => null);
  if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return null;
  return blocksUsageFor(state.status.get(key), ref.engineKey, accountId) ? null : harnessCached;
}

export async function readPluginEnginePoolAccountUsages(
  providerId: string,
  options?: { cacheOnly?: boolean },
): Promise<'unsupported' | PluginEnginePoolAccountUsage[] | undefined> {
  if (!parsePluginEngineProviderId(providerId)) return undefined;
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return [];
  const engine = liveEngine(ref.engineKey);
  if (!engine || engine.availability.state === 'unavailable') return [];
  if (!engine.reportsUsage) return 'unsupported';
  const cacheOnly = options?.cacheOnly === true;
  if (!engine.accounts?.methods.length) {
    const owner = activeOwnerScopeKey();
    const usage = await readPluginHarnessUsage(ref.engineKey, undefined, cacheOnly ? { cacheOnly: true } : undefined).catch(() => null);
    if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) {
      throw new Error('Subscription account owner changed');
    }
    const latest = liveEngine(ref.engineKey);
    if (!latest || latest.availability.state === 'unavailable') return [];
    if (!latest.reportsUsage) return 'unsupported';
    return [{ usage }];
  }
  const state = currentRuntime();
  const pool = effectivePluginEnginePool(ref.engineKey);
  const accounts = providerAccounts(pool, ref.suffix).filter((account) => !account.paused);
  if (accounts.length === 0) return [];
  const reads = await Promise.all(
    accounts.map(async (account) => {
      const key = accountKey(ref.engineKey, account.id);
      if (cacheOnly) {
        const status = state.status.get(key);
        const usage = await readCachedUsage(state, ref, account.id).catch(() => null);
        const genAfter = state.usageGeneration.get(key) ?? 0;
        return { account, status, usage, genAfter };
      }
      const { status, usage } = await readAccountStatusAndUsage(state, ref, account.id, { statusCadence: 'background' });
      const genAfter = state.usageGeneration.get(key) ?? 0;
      return { account, status, usage, genAfter };
    }),
  );
  assertOwner(state);
  const latestRef = resolvePluginEngineProvider(providerId);
  const latestEngine = latestRef && liveEngine(latestRef.engineKey);
  if (!latestRef || !latestEngine || latestEngine.availability.state === 'unavailable') return [];
  if (!latestEngine.reportsUsage) return 'unsupported';
  const latestServing = new Map(
    providerAccounts(effectivePluginEnginePool(latestRef.engineKey), latestRef.suffix)
      .filter((account) => !account.paused)
      .map((account) => [account.id, account]),
  );
  const distinct = new Set([...latestServing.keys()].map(id => {
    const snapshot = state.status.get(accountKey(latestRef.engineKey, id));
    return snapshot?.status?.state === 'signed-in' && snapshot.status.fingerprint
      ? `fp:${snapshot.status.fingerprint}` : `id:${id}`;
  })).size;
  const now = Date.now();
  return reads
    .filter((entry) => {
      const latestAccount = latestServing.get(entry.account.id);
      if (latestAccount === undefined) return false;
      const key = accountKey(latestRef.engineKey, entry.account.id);
      const latestStatus = state.status.get(key) ?? entry.status;
      if (cacheOnly && latestStatus === undefined) {
        return !latestAccount.reloginIdentity && (latestAccount.id === 'default' || entry.usage !== null);
      }
      return admissibleFor(latestStatus, latestAccount);
    })
    .map((entry) => {
      const key = accountKey(latestRef.engineKey, entry.account.id);
      const snapshot = state.status.get(key);
      const loggingIn = [...state.logins.values()].some(login =>
        login.engineKey === latestRef.engineKey && login.accountId === entry.account.id);
      return {
        usage: (state.usageGeneration.get(key) ?? 0) === entry.genAfter
          ? entry.usage
          : (state.usage.get(key)?.usage ?? null),
        routing: {
          admissible: !loggingIn && admissibleFor(snapshot, latestServing.get(entry.account.id)!),
          supportedModels: snapshot?.status?.models,
          coolingScopes: distinct >= 2 ? currentCooling(state.cooling.get(key), now) : {},
        },
      };
    });
}

type AccountViewState = Pick<
  RuntimeState,
  'status' | 'usage' | 'cooling' | 'running' | 'logins' | 'modelCatalogs' | 'liveModelSupport' | 'failedResumeModels'
>;

function accountStatus(
  state: AccountViewState,
  engineKey: string,
  account: PluginEngineAccountConfig,
): SubscriptionAccountView['status'] {
  const key = accountKey(engineKey, account.id);
  const snapshot = state.status.get(key);
  if (!snapshot || snapshot.failed || identityUnconfirmed(snapshot, account)) return 'unavailable';
  if (!signedInFor(snapshot, account)) return 'signed-out';
  if (needsVerification(snapshot)) return 'unavailable';
  const cooling = currentCooling(state.cooling.get(key), Date.now())[''];
  return cooling || pluginUsageState(state.usage.get(key)?.usage, undefined, Date.now(), engineKey).limited ? 'limited' : 'ready';
}

function pluginAccountKey(ref: PluginEngineProviderRef, fingerprint: string): string {
  const parsed = parsePluginStoragePart(ref.ghostId);
  const scope = parsed
    ? (isOrganizationPluginNamespace(parsed.namespace)
      ? `${ref.ghostId}:${ref.harnessId}`
      : `${parsed.ghostId}:${ref.harnessId}`)
    : ref.engineKey;
  const digest = createHash('sha256').update(JSON.stringify(['plugin-account', scope, fingerprint])).digest('hex');
  return `plugin:${digest}`;
}

function accountView(
  state: AccountViewState, ref: PluginEngineProviderRef, account: PluginEngineAccountConfig,
  includeCapacity = true,
): SubscriptionAccountView {
  const key = accountKey(ref.engineKey, account.id);
  const snapshot = state.status.get(key);
  const live = displayIdentity(snapshot?.status);
  const unconfirmed = identityUnconfirmed(snapshot, account);
  const mismatch = !unconfirmed && !!account.reloginIdentity && snapshot?.status?.state === 'signed-in' && !signedInFor(snapshot, account);
  const identity = mismatch || unconfirmed ? account.reloginIdentity : live ?? account.lastConfirmedIdentity;
  const remembered = snapshot?.failed && !account.reloginIdentity ? snapshot.confirmedPlan : undefined;
  const plan = mismatch || unconfirmed ? undefined : snapshot?.status?.plan
    ?? (remembered && remembered.email.toLowerCase() === identity?.toLowerCase() ? remembered.plan : undefined);
  const viewAccountKey = !mismatch && signedInFor(snapshot, account) && snapshot?.status?.fingerprint
    ? pluginAccountKey(ref, snapshot.status.fingerprint)
    : undefined;
  const usage = mismatch || unconfirmed ? undefined : state.usage.get(key)?.usage;
  const activeCooling = currentCooling(state.cooling.get(key), Date.now());
  const coolingScopes = Object.keys(activeCooling).length > 0 ? activeCooling : undefined;
  let directory = '';
  try { directory = dirOf(ref, account.id) ?? ''; } catch { }
  return {
    id: account.id,
    paused: account.paused,
    limit: account.limit,
    ...(account.limitSet ? { limitSet: true as const } : {}),
    weight: account.weight,
    ...(viewAccountKey ? { accountKey: viewAccountKey } : {}),
    ...(account.label ? { label: account.label } : {}),
    ...(identity ? { identity } : {}),
    ...(plan ? { plan } : {}),
    directory,
    status: accountStatus(state, ref.engineKey, account),
    ...(mismatch ? { authIssue: 'account-mismatch' as const, ...(live ? { signedInIdentity: live } : {}) }
      : signedInFor(snapshot, account) && snapshot?.status?.verification
        ? { authIssue: 'verification-required' as const, verificationUrl: snapshot.status.verification.url } : {}),
    running: state.running.get(key)?.size ?? 0,
    ...(usage ? { usage: { plugin: usage } } : {}),
    ...(includeCapacity && usage
      ? (() => {
          const capacity = readPluginEngineCapacityEstimates(ref.engineKey, account.id, usage, undefined, undefined, { includeShort: true });
          return capacity.length > 0 ? { capacity } : {};
        })()
      : {}),
    ...(coolingScopes ? { coolingScopes } : {}),
  };
}

function displayedPluginEngineAccounts(
  state: AccountViewState,
  engineKey: string,
  accounts: PluginEngineAccountConfig[],
  suffix: string | null,
  boundAccountId?: string,
): PluginEngineAccountConfig[] {
  if (suffix !== null || accounts.length < 2 || boundAccountId === 'default') return accounts;
  const original = accounts.find(account => account.id === 'default');
  const key = accountKey(engineKey, 'default');
  if (!original || !isUntouchedDefaultAccount(original)
    || !isConfirmedSignedOutDefault(state.status.get(key))
    || (state.running.get(key)?.size ?? 0) > 0
    || hasActiveLogin(state, engineKey, 'default')
    || hasPluginEngineAccountBinding(engineKey, 'default')) return accounts;
  return accounts.filter(account => account !== original);
}

export async function readPluginEnginePoolView(
  providerId: string,
  taskId?: string,
  refresh: boolean | 'background' | { retryStatus?: true | string; refreshUsageAccountId?: string; forceRefresh?: boolean; staleWhileRevalidate?: boolean; background?: boolean } = false,
): Promise<SubscriptionPoolView> {
  const ref = resolvePluginEngineProvider(providerId);
  const engine = ref && liveEngine(ref.engineKey);
  if (!ref || !engine?.accounts) throw new Error('Account not found');
  const state = currentRuntime();
  const pool = effectivePluginEnginePool(ref.engineKey);
  const accounts = engine.accounts.methods.length ? providerAccounts(pool, ref.suffix) : [DEFAULT_PLUGIN_ENGINE_ACCOUNT];
  const displayRead = typeof refresh === 'object' && !refresh.background && !taskId;
  const forceAll = refresh === true || (typeof refresh === 'object' && refresh.forceRefresh === true);
  const background = refresh === 'background' || (typeof refresh === 'object' && refresh.background === true
    && !forceAll && !refresh.retryStatus && refresh.refreshUsageAccountId === undefined);
  const staleWhileRevalidate = typeof refresh === 'object' && refresh.staleWhileRevalidate === true
    && !forceAll && !refresh.retryStatus && refresh.refreshUsageAccountId === undefined;
  const isPassiveSwr = staleWhileRevalidate && !taskId;
  const useBackgroundStatus = background || isPassiveSwr;
  if (typeof refresh === 'object' && refresh.refreshUsageAccountId !== undefined) {
    const target = accounts.find(account => account.id === refresh.refreshUsageAccountId);
    if (!engine.reportsUsage || !target || blocksUsageFor(state.status.get(accountKey(ref.engineKey, target.id)), ref.engineKey, target.id))
      throw new Error('Account not found');
    await readUsage(state, ref, target.id, 'usage-only');
  } else {
    const now = Date.now();
    await Promise.all(accounts.map(async account => {
      const retry = typeof refresh === 'object' && (refresh.retryStatus === true || refresh.retryStatus === account.id);
      const key = accountKey(ref.engineKey, account.id);
      const cachedStatus = state.status.get(key);
      const pausedStatusHealthy = Boolean(account.paused && cachedStatus && !cachedStatus.failed);
      if (background && !staleWhileRevalidate && pausedStatusHealthy) return;
      const cachedUsage = state.usage.get(key);
      const statusFresh = background
        ? isBackgroundStatusFresh(state, key, cachedStatus, now)
        : isPassiveSwr
          ? (!hasActiveLogin(state, ref.engineKey, account.id)
            && (cachedStatus?.failed
              ? isBackgroundStatusFresh(state, key, cachedStatus, now)
              : canReusePassiveStatus(cachedStatus, account, now)))
          : isStatusFresh(cachedStatus, now);
      const cadence: StatusReadCadence = retry || forceAll
        ? 'foreground'
        : background
          ? 'background'
          : isPassiveSwr
            ? 'passive'
            : 'foreground';
      const skipStatus = (useBackgroundStatus && pausedStatusHealthy)
        || (statusFresh && cadence !== 'foreground');
      const returnCached = staleWhileRevalidate && cachedStatus && !cachedStatus.failed;
      const reuseUsage = staleWhileRevalidate && cachedUsage && !cachedUsage.timedOut && !cachedUsage.hydrated;
      if (returnCached || reuseUsage) {
        const statusPromise = skipStatus ? undefined : readStatus(state, ref, account.id, retry ? 'retry' : forceAll, cadence);
        if (returnCached) void statusPromise?.catch(() => undefined);
        const usagePromise = reuseUsage
          ? (isUsageFresh(cachedUsage, now)
            ? Promise.resolve()
            : (void readUsage(state, ref, account.id, false, displayRead).catch(() => undefined), Promise.resolve()))
          : readUsage(state, ref, account.id, forceAll, displayRead);
        await Promise.all([returnCached ? undefined : statusPromise, usagePromise]).catch(() => {});
        return;
      }
      await readAccountStatusAndUsage(state, ref, account.id, {
        skipStatus,
        statusForce: retry ? 'retry' : forceAll,
        statusCadence: cadence,
        usageForce: forceAll,
        firstReading: displayRead,
      }).catch(() => {});
    }));
  }
  assertOwner(state);
  const view = projectPluginEnginePool(state, ref, engine.accounts, pool, accounts, taskId);
  if (engine.reportsUsage && view.pluginEngine) {
    view.pluginEngine.canRefreshUsage = true;
    for (const row of view.accounts) {
      const key = accountKey(ref.engineKey, row.id);
      const account = accounts.find(entry => entry.id === row.id);
      const snapshot = state.status.get(key);
      if (row.authIssue || blocksUsageFor(snapshot, ref.engineKey, row.id) || (account && identityUnconfirmed(snapshot, account))) continue;
      const preview = displayRead && (!refresh.refreshUsageAccountId || refresh.refreshUsageAccountId === row.id)
        ? state.usageFlights.get(key)?.preview : undefined;
      if (preview) {
        row.usage = { plugin: preview };
        delete row.capacity;
      } else if (state.usage.get(key)?.timedOut) row.usageRefreshTimedOut = true;
    }
  }
  return view;
}

function projectPluginEnginePool(
  state: AccountViewState,
  ref: PluginEngineProviderRef,
  engine: NonNullable<PluginHarness['accounts']>,
  pool: PluginEnginePoolConfig,
  accounts: PluginEngineAccountConfig[],
  taskId: string | undefined,
  statusReadOnly = false,
): SubscriptionPoolView {
  const bound = taskId ? readPluginEngineBinding(ref.engineKey, `task:${taskId}`) : undefined;
  return {
    providerId: ref.providerId,
    configured: true,
    strategy: providerStrategy(pool, ref.suffix),
    ...(taskId !== undefined ? { boundAccountId: bound?.accountId ?? null } : {}),
    accounts: displayedPluginEngineAccounts(state, ref.engineKey, accounts, ref.suffix, bound?.accountId)
      .map(account => accountView(state, ref, account, !statusReadOnly)),
    pluginEngine: {
      engineKey: ref.engineKey,
      methods: engine.methods.map(method => ({ ...method })),
      ...(ref.suffix ? { separate: true as const } : {}),
      ...(statusReadOnly ? { statusReadOnly: true as const } : {}),
    },
  };
}

function cachedAccountRuntime(): AccountViewState {
  const owner = activeOwnerScopeKey();
  if (isAppSessionBoundaryPending()) throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
  const cached = runtime?.owner === owner ? runtime : null;
  const now = Date.now();
  return {
    status: new Map(cached ? [...cached.status].filter(([, value]) => isStatusFresh(value, now)) : []),
    usage: new Map(cached ? [...cached.usage].filter(([, value]) => isUsageFresh(value, now)) : []),
    running: cached?.running ?? new Map(),
    cooling: cached?.cooling ?? new Map(),
    logins: cached?.logins ?? new Map(),
    modelCatalogs: cached?.modelCatalogs ?? new Map(),
    liveModelSupport: cached?.liveModelSupport ?? new Map(),
    failedResumeModels: cached?.failedResumeModels ?? new Map(),
  };
}

export function readPluginEnginePoolSnapshot(providerId: string, taskId?: string): SubscriptionPoolView {
  const state = cachedAccountRuntime();
  const ref = resolvePluginEngineProvider(providerId);
  const engine = ref && readPublishedPluginHarness(ref.engineKey);
  if (!ref || !engine?.accounts) {
    return { providerId, configured: false, strategy: DEFAULT_ROUTE_STRATEGY, accounts: [] };
  }
  const pool = effectivePluginEnginePool(ref.engineKey);
  const accounts = engine.accounts.methods.length ? providerAccounts(pool, ref.suffix) : [DEFAULT_PLUGIN_ENGINE_ACCOUNT];
  return projectPluginEnginePool(state, ref, engine.accounts, pool, accounts, taskId, true);
}

export function readPluginEngineSessionAccountSnapshot(
  providerId: string,
  keys: { sessionId?: string; nativeSessionId?: string; model?: string },
): PluginEngineSessionAccountView {
  const state = cachedAccountRuntime();
  const ref = resolvePluginEngineProvider(providerId);
  const engine = ref && readPublishedPluginHarness(ref.engineKey);
  if (!ref || !engine) return { providerId, state: 'unavailable' };
  if (!engine.accounts?.methods.length) return { providerId, state: 'legacy' };
  const binding = readPluginEngineTaskAccount(ref.engineKey, keys.sessionId, keys.nativeSessionId)
    ?? (keys.nativeSessionId ? { accountId: 'default' } : undefined);
  if (!binding) return { providerId, state: 'unassigned' };
  const pool = effectivePluginEnginePool(ref.engineKey);
  const account = pool.accounts.find(entry => entry.id === binding.accountId);
  const suffix = account ? accountSuffix(pool, account.id) : ref.suffix;
  const siblings = providerAccounts(pool, suffix);
  const canReplace = () => siblings.some(candidate => {
    if (candidate.id === binding.accountId || candidate.paused || hasActiveLogin(state, ref.engineKey, candidate.id)) return false;
    const key = accountKey(ref.engineKey, candidate.id);
    const snapshot = state.status.get(key);
    return !snapshot?.failed && signedInFor(snapshot, candidate) && !accountBlocked(state, ref.engineKey, candidate, keys.model)
      && (state.running.get(key)?.size ?? 0) < effectiveConcurrencyLimit(candidate);
  });
  if (!account) return { providerId, state: 'unavailable', switchAvailable: canReplace() };
  const blocked = !account.paused && accountBlocked(state, ref.engineKey, account, keys.model, binding, false, keys);
  const displayed = displayedPluginEngineAccounts(state, ref.engineKey, siblings, suffix, account.id);
  return {
    providerId,
    state: 'bound',
    account: {
      isDefault: account.id === 'default',
      number: displayed.indexOf(account) + 1,
      paused: account.paused,
      status: accountStatus(state, ref.engineKey, account),
      ...(blocked ? { blocked: true as const, switchAvailable: canReplace() } : account.paused ? { switchAvailable: canReplace() } : {}),
    },
  };
}

async function withPool(
  ref: PluginEngineProviderRef,
  edit: (pool: PluginEnginePoolConfig) => PluginEnginePoolConfig,
): Promise<void> {
  await updatePluginEnginePool(ref.engineKey, edit);
  changed(ref.engineKey);
}

function requireAccount(pool: PluginEnginePoolConfig, ref: PluginEngineProviderRef, accountId: string): PluginEngineAccountConfig {
  const account = pool.accounts.find(entry => entry.id === accountId);
  if (!account || accountSuffix(pool, accountId) !== ref.suffix) throw new Error('Account not found');
  return account;
}

function hasActiveLogin(state: Pick<RuntimeState, 'logins'>, engineKey: string, accountId: string): boolean {
  return [...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === accountId);
}

function isUntouchedDefaultAccount(account: PluginEngineAccountConfig): boolean {
  return account.id === 'default'
    && !account.paused
    && !Number.isFinite(effectiveConcurrencyLimit(account))
    && account.weight === 1
    && !account.label
    && !account.lastConfirmedIdentity
    && !account.reloginIdentity;
}

function isConfirmedSignedOutDefault(snapshot: StatusSnapshot | undefined): boolean {
  return !!snapshot && !snapshot.failed && snapshot.status?.state === 'signed-out' && !displayIdentity(snapshot.status);
}

async function runLogin(
  state: RuntimeState,
  ref: PluginEngineProviderRef,
  loginKey: string,
  accountId: string,
  created: boolean,
  method: GhostHarnessAccountMethod,
  secret: string | undefined,
  beforeLogin?: () => Promise<boolean | void>,
): Promise<boolean> {
  const fullKey = `${ref.engineKey}|${loginKey}`;
  if (state.logins.has(fullKey) || hasActiveLogin(state, ref.engineKey, accountId))
    throw new Error('login_in_progress');
  const dir = dirOf(ref, accountId);
  const login: LoginState = { engineKey: ref.engineKey, accountId, dir, created };
  state.logins.set(fullKey, login);
  changed(ref.engineKey);
  try {
    if (dir) await ensurePluginEngineAccountDir(dir);
    if (await beforeLogin?.() === false) {
      if (login.cancelled) throw new Error('login_cancelled');
      return false;
    }
    assertOwner(state);
    if (login.cancelled) throw new Error('login_cancelled');
    login.started = true;
    invalidatePoolAccountUsage(state, ref.engineKey, accountId);
    let result: Awaited<ReturnType<typeof loginPluginHarnessAccount>>;
    try {
      result = await loginPluginHarnessAccount(ref.engineKey, dir, method.id, secret);
    } finally {
      if (runtime === state && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
        invalidatePoolAccountUsage(state, ref.engineKey, accountId);
      }
    }
    assertOwner(state);
    if (login.cancelled) throw new Error('login_cancelled');
    if (!result.ok) {
      switch (result.error) {
        case 'cancelled': throw new Error('login_cancelled');
        case 'timeout': throw new Error('timeout');
        case 'busy': throw new Error('login_in_progress');
        case 'unsupported': throw new Error('login_unsupported');
        case 'invalid-secret': throw new Error('login_invalid_secret');
        case 'failed': throw new PluginAccountLoginError('login');
        default: throw new Error('login_failed');
      }
    }
    const attempts = created && method.kind === 'browser' ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const confirmed = await readStatus(state, ref, accountId, true);
      assertOwner(state);
      if (login.cancelled) throw new Error('login_cancelled');
      if (confirmed.failed) continue;
      if (confirmed.status?.state !== 'signed-in') throw new PluginAccountLoginError('confirmation');
      if (created || isPoolMember(ref.engineKey, accountId)) {
        void refreshAccountUsage(state, ref, accountId, created);
      }
      return true;
    }
    throw new AccountServiceUnreachableError('plugin-unavailable');
  } finally {
    if (state.logins.get(fullKey)?.accountId === accountId) state.logins.delete(fullKey);
    changed(ref.engineKey);
  }
}

async function refreshAccountUsage(
  state: RuntimeState,
  ref: PluginEngineProviderRef,
  accountId: string,
  created = false,
): Promise<void> {
  const key = accountKey(ref.engineKey, accountId);
  await state.usageFlights.get(key)?.complete.catch(() => null);
  if (
    runtime !== state
    || state.owner !== activeOwnerScopeKey()
    || isAppSessionBoundaryPending()
    || (!created && !isPoolMember(ref.engineKey, accountId))
    || blocksUsageFor(state.status.get(key), ref.engineKey, accountId)
  ) return;
  await readUsage(state, ref, accountId, true).catch(() => null);
}

export async function runPluginEngineAccountCommand(
  command: SubscriptionAccountCommand & { methodId?: string; secret?: string },
  options?: { staleWhileRevalidate?: boolean },
): Promise<SubscriptionPoolView> {
  const ref = parsePluginEngineProviderId(command.providerId);
  if (!ref) throw new Error('Account not found');
  const state = currentRuntime();
  const engine = liveEngine(ref.engineKey);
  if (!engine?.accounts) throw new Error('Account not found');
  const multi = engine.accounts.methods.length > 0;
  const methodFor = (id: string | undefined) => {
    const method = engine.accounts!.methods.find(entry => entry.id === id) ?? (id === undefined ? engine.accounts!.methods[0] : undefined);
    if (!method) throw new Error('login_failed');
    return method;
  };
  switch (command.action) {
    case 'read':
      return readPluginEnginePoolView(command.providerId, command.taskId, {
        ...command,
        ...(options?.staleWhileRevalidate === true && command.forceRefresh !== true ? { staleWhileRevalidate: true } : {}),
      });
    case 'add': {
      if (!multi) throw new Error('Account not found');
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (ref.suffix !== null && !pool.providers?.[ref.suffix]) throw new Error('Account not found');
      if (pool.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
      const method = methodFor(command.methodId);
      const accountId = newPluginEngineAccountId();
      try {
        await runLogin(state, ref, command.loginKey, accountId, true, method, command.secret);
      } catch (error) {
        const dir = dirOf(ref, accountId);
        if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      const identity = displayIdentity(state.status.get(accountKey(ref.engineKey, accountId))?.status);
      await withPool(ref, current => {
        if (current.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
        return {
          ...current,
          accounts: [...current.accounts, { ...DEFAULT_PLUGIN_ENGINE_ACCOUNT, id: accountId, ...(identity ? { lastConfirmedIdentity: identity } : {}) }],
          ...(ref.suffix ? { placement: { ...current.placement, [accountId]: ref.suffix } } : {}),
        };
      });
      void clearPluginEngineAccountCooling(ref.engineKey, accountId);
      const retryStatus = ref.suffix === null && pool.accounts.length === 1 && pool.accounts[0]?.id === 'default'
        ? 'default' : undefined;
      return readPluginEnginePoolView(command.providerId, undefined, { retryStatus });
    }
    case 'create': {
      if (!multi || ref.suffix !== null) throw new Error('Account not found');
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (pool.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
      const method = methodFor(command.methodId);
      const accountId = newPluginEngineAccountId();
      try {
        await runLogin(state, ref, command.loginKey, accountId, true, method, command.secret);
      } catch (error) {
        const dir = dirOf(ref, accountId);
        if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      const identity = displayIdentity(state.status.get(accountKey(ref.engineKey, accountId))?.status);
      let createdSuffix = '';
      await withPool(ref, current => {
        if (current.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
        const providers = current.providers ?? {};
        createdSuffix = newPluginEngineProviderSuffix(new Set(Object.keys(providers)));
        return {
          ...current,
          accounts: [...current.accounts, { ...DEFAULT_PLUGIN_ENGINE_ACCOUNT, id: accountId, ...(identity ? { lastConfirmedIdentity: identity } : {}) }],
          providers: { ...providers, [createdSuffix]: { strategy: DEFAULT_ROUTE_STRATEGY } },
          placement: { ...current.placement, [accountId]: createdSuffix },
        };
      });
      void clearPluginEngineAccountCooling(ref.engineKey, accountId);
      return readPluginEnginePoolView(pluginEngineProviderId(ref.engineKey, createdSuffix));
    }
    case 'accept-sign-in': {
      if (!multi || !isAntigravityProviderId(command.providerId)) throw new Error('Account not found');
      const { accountId, previousIdentity, signedInIdentity } = command;
      const key = accountKey(ref.engineKey, accountId);
      const check = (pool: PluginEnginePoolConfig) => {
        assertOwner(state);
        const account = requireAccount(pool, ref, accountId);
        if (state.running.get(key)?.size || hasActiveLogin(state, ref.engineKey, accountId))
          throw new Error('Account is in use');
        if (account.reloginIdentity !== previousIdentity || previousIdentity.toLowerCase() === signedInIdentity.toLowerCase())
          throw new Error('Subscription accounts changed');
      };
      check(effectivePluginEnginePool(ref.engineKey));
      const snapshot = await readStatus(state, ref, accountId, true);
      if (snapshot.failed) throw new AccountServiceUnreachableError('plugin-unavailable');
      await updatePluginEnginePool(ref.engineKey, pool => {
        check(pool);
        if (state.status.get(key) !== snapshot || state.statusFlights.has(key)
          || snapshot.status?.state !== 'signed-in' || snapshot.status.identity?.email !== signedInIdentity)
          throw new Error('Subscription accounts changed');
        return {
          ...pool,
          accounts: pool.accounts.map(entry => entry.id !== accountId ? entry
            : { ...entry, reloginIdentity: undefined, lastConfirmedIdentity: signedInIdentity }),
        };
      });
      assertOwner(state);
      state.cooling.delete(key);
      state.coolingRecordedAt.delete(key);
      void clearPluginEngineAccountCooling(ref.engineKey, accountId);
      invalidateAccountHarnessUsage(ref, accountId);
      invalidatePoolAccountUsage(state, ref.engineKey, accountId, { keepNullEntry: true });
      changed(ref.engineKey);
      void refreshAccountUsage(state, ref, accountId);
      return readPluginEnginePoolView(command.providerId);
    }
    case 'login': {
      if (!multi) throw new Error('Account not found');
      const pool = effectivePluginEnginePool(ref.engineKey);
      const account = requireAccount(pool, ref, command.accountId);
      if ((state.running.get(accountKey(ref.engineKey, account.id))?.size ?? 0) > 0) throw new Error('Account is in use');
      const method = methodFor(command.methodId);
      const shown = state.status.get(accountKey(ref.engineKey, account.id))?.status;
      const original = account.lastConfirmedIdentity ?? (shown?.state === 'signed-in' ? displayIdentity(shown) : undefined);
      const started = await runLogin(state, ref, command.loginKey, account.id, false, method, command.secret, async () => {
        if (!original) return;
        await withPool(ref, current => ({
          ...current,
          accounts: current.accounts.map(entry => entry.id === account.id ? { ...entry, reloginIdentity: original } : entry),
        }));
        const before = await readStatus(state, ref, account.id, true);
        assertOwner(state);
        const current = before.status?.state === 'signed-in' ? displayIdentity(before.status) : undefined;
        if (!current || current.toLowerCase() === original.toLowerCase()) return;
        const email = before.status?.identity?.email;
        if (account.id === 'default' && isAntigravityProviderId(command.providerId)
          && command.canConfirmSignIn !== false
          && isSwitchableAccountIdentity(original)
          && isSwitchableAccountIdentity(email) && email === current) return false;
        throw new Error('account_signed_in_elsewhere');
      });
      if (!started) return readPluginEnginePoolView(command.providerId);
      const identity = displayIdentity(state.status.get(accountKey(ref.engineKey, account.id))?.status);
      if (original && !identity?.trim()) throw new AccountServiceUnreachableError('plugin-unavailable');
      if (original && identity?.toLowerCase() !== original.toLowerCase()) throw new Error('account_mismatch');
      await withPool(ref, current => ({
        ...current,
        accounts: current.accounts.map(entry => entry.id !== account.id ? entry
          : { ...entry, reloginIdentity: undefined, ...(identity ? { lastConfirmedIdentity: identity } : {}) }),
      }));
      state.cooling.delete(accountKey(ref.engineKey, account.id));
      state.coolingRecordedAt.delete(accountKey(ref.engineKey, account.id));
      void clearPluginEngineAccountCooling(ref.engineKey, account.id);
      return readPluginEnginePoolView(command.providerId);
    }
    case 'cancel': {
      const login = state.logins.get(`${ref.engineKey}|${command.loginKey}`);
      if (login) {
        login.cancelled = true;
        if (login.started) await cancelPluginHarnessAccountLogin(ref.engineKey, login.dir).catch(() => {});
      }
      return readPluginEnginePoolView(command.providerId);
    }
    case 'remove': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      requireAccount(pool, ref, command.accountId);
      if ((state.running.get(accountKey(ref.engineKey, command.accountId))?.size ?? 0) > 0) throw new Error('Account is in use');
      await withPool(ref, current => {
        const placement = { ...current.placement };
        delete placement[command.accountId];
        return { ...current, accounts: current.accounts.filter(entry => entry.id !== command.accountId), placement };
      });
      assertOwner(state);
      clearPluginEngineAccountCapacity(ref.engineKey, command.accountId);
      const key = accountKey(ref.engineKey, command.accountId);
      state.modelCatalogs.delete(key);
      state.failedResumeModels.delete(key);
      forgetPluginAccountModels(key);
      if (command.accountId === 'default') rememberPluginHarnessModels(ref.engineKey, []);
      const login = state.status.get(key)?.quotaLogin;
      if (login) login.recent = undefined;
      state.cooling.delete(key);
      state.coolingRecordedAt.delete(key);
      void clearPluginEngineAccountCooling(ref.engineKey, command.accountId);
      invalidateAccountHarnessUsage(ref, command.accountId);
      invalidatePoolAccountUsage(state, ref.engineKey, command.accountId);
      return readPluginEnginePoolView(command.providerId);
    }
    case 'reorder': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      for (const id of command.accountIds) requireAccount(pool, ref, id);
      const order = command.accountIds;
      await withPool(ref, current => {
        const moving = new Set(order);
        const byId = new Map(current.accounts.map(entry => [entry.id, entry]));
        let next = 0;
        return { ...current, accounts: current.accounts.map(entry => (moving.has(entry.id) ? byId.get(order[next++]!) ?? entry : entry)) };
      });
      return readPluginEnginePoolView(command.providerId);
    }
    case 'configure': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (command.accountId !== undefined) requireAccount(pool, ref, command.accountId);
      await withPool(ref, current => ({
        ...current,
        ...(command.strategy && ref.suffix === null ? { strategy: command.strategy } : {}),
        ...(command.strategy && ref.suffix !== null
          ? { providers: { ...current.providers, [ref.suffix]: { strategy: command.strategy } } } : {}),
        accounts: current.accounts.map(entry => entry.id !== command.accountId ? entry : {
          ...entry,
          ...(command.paused !== undefined ? { paused: command.paused } : {}),
          ...(command.limit !== undefined ? concurrencyLimitPatch(command.limit) : {}),
          ...(command.weight !== undefined ? { weight: command.weight } : {}),
          ...(command.label !== undefined ? { label: command.label ?? undefined } : {}),
        }),
      }));
      return readPluginEnginePoolView(command.providerId);
    }
    case 'place': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      requireAccount(pool, ref, command.accountId);
      const target = command.target === null ? null : parsePluginEngineProviderId(command.target);
      if (command.target !== null && (!target || target.engineKey !== ref.engineKey
        || (target.suffix !== null && !pool.providers?.[target.suffix]))) throw new Error('Account not found');
      let createdSuffix: string | null = null;
      await withPool(ref, current => {
        const placement = { ...current.placement };
        let providers = current.providers ?? {};
        if (target === null) {
          createdSuffix = newPluginEngineProviderSuffix(new Set(Object.keys(providers)));
          providers = { ...providers, [createdSuffix]: { strategy: DEFAULT_ROUTE_STRATEGY } };
          placement[command.accountId] = createdSuffix;
        } else if (target.suffix === null) delete placement[command.accountId];
        else placement[command.accountId] = target.suffix;
        return { ...current, providers, placement };
      });
      return readPluginEnginePoolView(createdSuffix ? pluginEngineProviderId(ref.engineKey, createdSuffix) : command.providerId)
        .catch(() => readPluginEnginePoolView(pluginEngineProviderId(ref.engineKey)));
    }
    case 'merge': {
      const target = parsePluginEngineProviderId(command.target);
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (ref.suffix === null || !target || target.engineKey !== ref.engineKey || target.providerId === ref.providerId
        || (target.suffix !== null && !pool.providers?.[target.suffix])) throw new Error('Account not found');
      await withPool(ref, current => {
        const placement = { ...current.placement };
        for (const account of providerAccounts(current, ref.suffix)) {
          if (target.suffix === null) delete placement[account.id];
          else placement[account.id] = target.suffix;
        }
        return { ...current, placement };
      });
      return readPluginEnginePoolView(command.target);
    }
    case 'remove-provider': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (ref.suffix === null || !pool.providers?.[ref.suffix]) throw new Error('Account not found');
      const ids = new Set(providerAccounts(pool, ref.suffix).map(account => account.id));
      if ([...ids].some(id => (state.running.get(accountKey(ref.engineKey, id))?.size ?? 0) > 0)) throw new Error('Account is in use');
      await withPool(ref, current => {
        const placement = Object.fromEntries(Object.entries(current.placement ?? {}).filter(([id]) => !ids.has(id)));
        const providers = { ...current.providers };
        delete providers[ref.suffix!];
        return { ...current, accounts: current.accounts.filter(account => !ids.has(account.id)), placement, providers };
      });
      for (const id of ids) {
        clearPluginEngineAccountCapacity(ref.engineKey, id);
        const key = accountKey(ref.engineKey, id);
        const login = state.status.get(key)?.quotaLogin;
        if (login) login.recent = undefined;
        state.cooling.delete(key);
        state.coolingRecordedAt.delete(key);
        void clearPluginEngineAccountCooling(ref.engineKey, id);
        invalidateAccountHarnessUsage(ref, id);
        invalidatePoolAccountUsage(state, ref.engineKey, id);
      }
      return readPluginEnginePoolView(pluginEngineProviderId(ref.engineKey));
    }
    default:
      throw new Error('Account not found');
  }
}

export function resetPluginEngineAccountsRuntimeForTests(): void {
  runtime = null;
}
