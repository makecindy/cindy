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
  type PluginHarnessRegistry,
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
  clearPendingPluginEngineRemoteRevocation,
  deletePluginEngineBindings,
  effectivePluginEnginePool,
  hasPluginEngineAccountBinding,
  readPendingPluginEngineRemoteRevocations,
  readPluginEngineBinding,
  readPluginEnginePool,
  updatePluginEnginePool,
  writePluginEngineBindings,
  type PluginEngineAccountConfig,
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

interface LastKnownIdentity {
  email?: string;
  name?: string;
  detail?: string;
}

interface StatusSnapshot {
  status: GhostHarnessAccountStatus | null;
  failed: boolean;
  lastKnownSignedOut?: boolean;
  lastKnownNeedsVerification?: boolean;
  lastKnownIdentityConflict?: boolean;
  lastKnownIdentity?: LastKnownIdentity;
  confirmedPlan?: { email: string; plan: string };
  capacityPlan?: GoogleCapacityPlan;
  quotaLogin?: QuotaLogin;
  lastKnownUsageIdentity?: string | null;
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
const ANONYMOUS_USAGE_IDENTITY = JSON.stringify(['', '', '', '', '']);

interface PluginUsageEntry {
  usage: GhostHarnessUsage | null;
  at: number;
  timedOut?: boolean;
  failed?: boolean;
  identity?: string | null;
  lastQuota?: { usage: GhostHarnessUsage; at: number };
}

interface RuntimeState {
  epoch: number;
  owner: string;
  status: Map<string, StatusSnapshot>;
  statusActivitySeq: Map<string, number>;
  modelCatalogs: Map<string, { key?: string; pending?: unknown[] }>;
  statusFlights: Map<string, Promise<StatusSnapshot>>;
  usage: Map<string, PluginUsageEntry>;
  usageEpoch: Map<string, number>;
  engineGeneration: Map<string, number>;
  engineSignature: Map<string, string>;
  identityChangeSeq: Map<string, number>;
  unscopedUsageDirty: Set<string>;
  directUsageFlights: Map<string, number>;
  usageFlights: Map<string, {
    complete: Promise<GhostHarnessUsage | null>;
    firstReading: Promise<GhostHarnessUsage | null>;
    preview?: GhostHarnessUsage;
    identityAtStart: string | null;
    engineGenAtStart: number;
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
  pendingRemoteRevocations: Set<string>;
}

let runtime: RuntimeState | null = null;
let runtimeEpoch = 0;
let observedRegistry: PluginHarnessRegistry | null = null;
let stopObservingRegistry: (() => void) | null = null;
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
    runtimeEpoch += 1;
    runtime = {
      epoch: runtimeEpoch,
      owner,
      status: new Map(),
      statusActivitySeq: new Map(),
      modelCatalogs: new Map(),
      statusFlights: new Map(),
      usage: new Map(),
      usageEpoch: new Map(),
      engineGeneration: new Map(),
      engineSignature: new Map(),
      usageFlights: new Map(),
      identityChangeSeq: new Map(),
      unscopedUsageDirty: new Set(),
      directUsageFlights: new Map(),
      running: new Map(),
      pendingStarts: new Map(),
      lastPicked: new Map(),
      weightCounters: new Map(),
      cooling: new Map(),
      coolingLoadedAt: Date.now(),
      coolingRecordedAt: new Map(),
      logins: new Map(),
      pendingRemoteRevocations: new Set(),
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

function ensureRegistryObserved(reg: PluginHarnessRegistry): void {
  if (observedRegistry === reg) return;
  stopObservingRegistry?.();
  stopObservingRegistry = null;
  observedRegistry = reg;
  if (typeof reg.onChange !== 'function') return;
  stopObservingRegistry = reg.onChange(() => {
    const current = runtime;
    if (!current || current.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
    for (const engineKey of [...current.engineGeneration.keys()]) {
      syncEngineGeneration(current, engineKey);
    }
  });
}

function invalidateEngineRuntimeState(state: RuntimeState, engineKey: string): void {
  const prefix = `${engineKey}|`;
  const pool = readPluginEnginePool(engineKey);
  let hadVisibleChange = false;
  for (const [key, snap] of [...state.status.entries()]) {
    if (!key.startsWith(prefix)) continue;
    const accountId = key.slice(prefix.length);
    const poolAccount = pool?.accounts.find(entry => entry.id === accountId);
    const lastKnownSignedOut = isKnownSignedOut(snap);
    const lastKnownNeedsVerification = isKnownNeedsVerification(snap);
    const lastKnownIdentityConflict = snap.lastKnownIdentityConflict === true
      || (poolAccount ? hasConfirmedIdentityConflict(snap, poolAccount, engineKey) : false);
    const lastKnownIdentity = extractKnownIdentity(snap.status) ?? snap.lastKnownIdentity;
    if (lastKnownSignedOut || lastKnownNeedsVerification || lastKnownIdentityConflict || lastKnownIdentity) {
      state.status.set(key, {
        status: null,
        failed: true,
        at: 0,
        requestedAt: 0,
        ...(lastKnownSignedOut ? { lastKnownSignedOut: true } : {}),
        ...(lastKnownNeedsVerification ? { lastKnownNeedsVerification: true } : {}),
        ...(lastKnownIdentityConflict ? { lastKnownIdentityConflict: true } : {}),
        ...(lastKnownIdentity ? { lastKnownIdentity } : {}),
      });
    } else {
      state.status.delete(key);
    }
    hadVisibleChange = true;
  }
  for (const key of [...state.statusFlights.keys()]) {
    if (key.startsWith(prefix)) state.statusFlights.delete(key);
  }
  for (const key of [...state.usage.keys()]) {
    if (key.startsWith(prefix)) {
      state.usage.delete(key);
      hadVisibleChange = true;
    }
  }
  for (const key of [...state.usageFlights.keys()]) {
    if (key.startsWith(prefix)) state.usageFlights.delete(key);
  }
  for (const key of new Set([
    ...state.usageEpoch.keys(),
    ...state.identityChangeSeq.keys(),
    ...state.status.keys(),
    `${engineKey}|default`,
  ])) {
    if (key.startsWith(prefix)) {
      state.usageEpoch.set(key, (state.usageEpoch.get(key) ?? 0) + 1);
      state.identityChangeSeq.set(key, (state.identityChangeSeq.get(key) ?? 0) + 1);
      state.unscopedUsageDirty.add(key);
    }
  }
  if (hadVisibleChange) changed(engineKey);
}

function engineCapabilitySignature(engine: PluginHarness | undefined): string {
  const accounts = engine?.accounts
    ? engine.accounts.methods.map(method => `${method.id}:${method.kind}`).join(',')
    : 'none';
  return `${engine?.availability?.state ?? 'missing'}|${engine?.availability?.version ?? ''}|${engine?.reportsUsage ? '1' : '0'}|${accounts}|${engine?.remoteWorkspace ? '1' : '0'}${engine?.guestWorkspace ? '1' : '0'}${engine?.hostToolsOnly ? '1' : '0'}`;
}

function syncEngineGeneration(state: RuntimeState, engineKey: string): number {
  const reg = getPluginHarnessRegistry();
  ensureRegistryObserved(reg);
  const rawGen = reg.engineGeneration?.(engineKey);
  const prevGen = state.engineGeneration.get(engineKey);
  if (rawGen !== undefined) {
    if (prevGen === undefined) {
      state.engineGeneration.set(engineKey, rawGen);
      return rawGen;
    }
    if (prevGen !== rawGen) {
      state.engineGeneration.set(engineKey, rawGen);
      invalidateEngineRuntimeState(state, engineKey);
    }
    return rawGen;
  }
  const sig = engineCapabilitySignature(reg.list().find(harness => harness.key === engineKey));
  const prevSig = state.engineSignature.get(engineKey);
  if (prevGen === undefined) {
    state.engineGeneration.set(engineKey, 0);
    state.engineSignature.set(engineKey, sig);
    return 0;
  }
  if (prevSig !== sig) {
    const nextGen = prevGen + 1;
    state.engineGeneration.set(engineKey, nextGen);
    state.engineSignature.set(engineKey, sig);
    invalidateEngineRuntimeState(state, engineKey);
    return nextGen;
  }
  return prevGen;
}

function matchesEngineGeneration(state: RuntimeState, engineKey: string, expected: number): boolean {
  const reg = getPluginHarnessRegistry();
  const rawGen = reg.engineGeneration?.(engineKey);
  if (rawGen !== undefined) return rawGen === expected;
  if (state.engineGeneration.get(engineKey) !== expected) return false;
  return state.engineSignature.get(engineKey) === engineCapabilitySignature(reg.list().find(harness => harness.key === engineKey));
}

export function pluginEngineHasAccountPool(engineKey: string): boolean {
  return !!liveEngine(engineKey)?.accounts?.methods.length;
}

export function pluginEnginePublishesModel(engineKey: string, model: string | undefined): boolean {
  const id = concretePluginQuotaModel(model);
  return !!id && !!liveEngine(engineKey)?.models?.some(entry => entry.id === id);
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

function bindingMatchesProvider(
  pool: PluginEnginePoolConfig,
  ref: PluginEngineProviderRef,
  binding: { accountId: string; via?: string },
): boolean {
  const account = pool.accounts.find(entry => entry.id === binding.accountId);
  if (account) return accountSuffix(pool, account.id) === ref.suffix;
  return (binding.via ?? pluginEngineProviderId(ref.engineKey)) === ref.providerId;
}

function extractKnownIdentity(status: GhostHarnessAccountStatus | null | undefined): LastKnownIdentity | undefined {
  const email = status?.identity?.email?.trim();
  const name = status?.identity?.name?.trim();
  const detail = status?.identity?.detail?.trim();
  if (!email && !name && !detail) return undefined;
  return { ...(email ? { email } : {}), ...(name ? { name } : {}), ...(detail ? { detail } : {}) };
}

function bindingMatchesProviderStatically(
  pool: PluginEnginePoolConfig,
  ref: PluginEngineProviderRef,
  binding: { accountId: string },
): PluginEngineAccountConfig | undefined {
  if (isAppSessionBoundaryPending()) return undefined;
  const account = pool.accounts.find(entry => entry.id === binding.accountId);
  if (!account || account.paused || accountSuffix(pool, account.id) !== ref.suffix
    || account.pendingRemoteExposureConfirmation || hasReloginRequirement(account)) {
    return undefined;
  }
  const state = runtime?.owner === activeOwnerScopeKey() ? runtime : undefined;
  if (state && hasActiveLogin(state, ref.engineKey, account.id)) return undefined;
  return account;
}

function activeBindingMatchesProvider(
  pool: PluginEnginePoolConfig,
  ref: PluginEngineProviderRef,
  binding: { accountId: string },
): boolean {
  const account = bindingMatchesProviderStatically(pool, ref, binding);
  if (!account) return false;
  const state = runtime?.owner === activeOwnerScopeKey() ? runtime : undefined;
  const snapshot = state?.status.get(accountKey(ref.engineKey, binding.accountId));
  if (!snapshot || snapshot.failed || snapshot.status?.state !== 'signed-in') return false;
  if (blocksUsage(snapshot) || isKnownSignedOut(snapshot) || isKnownNeedsVerification(snapshot)
    || hasConfirmedIdentityConflict(snapshot, account, ref.engineKey)) {
    return false;
  }
  return signedInFor(snapshot, account, ref.engineKey);
}

function defaultCanProbeOnBase(engineKey: string): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const pool = readPluginEnginePool(engineKey);
  if (!pool) return true;
  const account = pool.accounts.find(entry => entry.id === 'default');
  if (!account || accountSuffix(pool, 'default') !== null || account.paused
    || account.pendingRemoteExposureConfirmation || hasReloginRequirement(account)) {
    return false;
  }
  const state = runtime?.owner === activeOwnerScopeKey() ? runtime : undefined;
  return !(state && hasActiveLogin(state, engineKey, 'default'));
}

export function isPluginEngineDefaultAccountOnBase(engineKey: string, sessionId?: string): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const pool = readPluginEnginePool(engineKey);
  if (!pool) {
    if (!liveEngine(engineKey)?.accounts?.methods.length) return true;
    const state = runtime?.owner === activeOwnerScopeKey() ? runtime : undefined;
    if (state) syncEngineGeneration(state, engineKey);
    const snapshot = state?.status.get(accountKey(engineKey, 'default'));
    return !(snapshot && (isKnownSignedOut(snapshot) || isKnownNeedsVerification(snapshot)));
  }
  const account = pool.accounts.find(entry => entry.id === 'default');
  if (!account || accountSuffix(pool, 'default') !== null || account.paused
    || account.pendingRemoteExposureConfirmation || hasReloginRequirement(account)) {
    return false;
  }
  if (sessionId) {
    for (const key of [`task:${sessionId}`, `native:${sessionId}`]) {
      const binding = readPluginEngineBinding(engineKey, key);
      if (binding && binding.accountId !== 'default') return false;
    }
  }
  const state = runtime?.owner === activeOwnerScopeKey() ? runtime : undefined;
  if (state && hasActiveLogin(state, engineKey, 'default')) return false;
  if (state) syncEngineGeneration(state, engineKey);
  const snapshot = state?.status.get(accountKey(engineKey, 'default'));
  if (isKnownSignedOut(snapshot) || isKnownNeedsVerification(snapshot)
    || hasConfirmedIdentityConflict(snapshot, account, engineKey)) return false;
  if (snapshot && !snapshot.failed && snapshot.status?.state === 'signed-in'
    && (needsVerification(snapshot) || !signedInFor(snapshot, account, engineKey))) {
    return false;
  }
  if (hasVerifiableConfirmedIdentity(account) && (!snapshot || snapshot.failed)) {
    return false;
  }
  return true;
}

export function listPluginEngineSeparateProviders(engineKey: string): Array<{ suffix: string; identity?: string }> {
  if (isAppSessionBoundaryPending()) return [];
  const pool = readPluginEnginePool(engineKey);
  if (!pool?.providers) return [];
  const activeRuntime = runtime?.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending() ? runtime : undefined;
  if (activeRuntime) syncEngineGeneration(activeRuntime, engineKey);
  const statusMap = activeRuntime?.status;
  return Object.keys(pool.providers).flatMap((suffix) => {
    const first = providerAccounts(pool, suffix)[0];
    if (!first) return [];
    const identity = displayIdentity(statusMap?.get(accountKey(engineKey, first.id))?.status) ?? first.lastConfirmedIdentity;
    return [{ suffix, ...(identity ? { identity } : {}) }];
  });
}

export function resolvePluginEngineProvider(providerId: string | null | undefined): PluginEngineProviderRef | null {
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref) return null;
  if (ref.suffix === null) return ref;
  return readPluginEnginePool(ref.engineKey)?.providers?.[ref.suffix] ? ref : null;
}

function collectSnapshotIdentities(
  snapshot: StatusSnapshot | undefined,
  add: (value: string | undefined) => void,
): void {
  add(snapshot?.status?.identity?.email);
  add(snapshot?.status?.identity?.name);
  add(snapshot?.status?.identity?.detail);
  add(snapshot?.lastKnownIdentity?.email);
  add(snapshot?.lastKnownIdentity?.name);
  add(snapshot?.lastKnownIdentity?.detail);
}

export function listPluginEngineAccountIdentities(providerId: string): string[] {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || ref.hostProviderId !== undefined) return [];
  const statusMap = runtime?.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()
    ? runtime.status
    : undefined;
  const pool = readPluginEnginePool(ref.engineKey);
  const identities = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) identities.add(trimmed);
  };
  if (!pool) {
    if (ref.suffix === null) {
      collectSnapshotIdentities(statusMap?.get(accountKey(ref.engineKey, 'default')), add);
    }
    return [...identities];
  }
  for (const account of providerAccounts(pool, ref.suffix)) {
    collectSnapshotIdentities(statusMap?.get(accountKey(ref.engineKey, account.id)), add);
    add(account.lastConfirmedIdentity);
    add(account.reloginIdentity);
  }
  return [...identities];
}

function quotaIdentityDigest(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? createHash('sha256').update(trimmed).digest('hex') : null;
}

function exactDigest(value: string | null | undefined): string | null {
  return value ? createHash('sha256').update(value).digest('hex') : null;
}

interface QuotaCacheKeyAccount {
  id: string;
  paused: boolean;
  pending: boolean;
  reloginKey: string | null;
  reloginId: string | null;
  reloginRequireEmail: boolean;
  persistedAccountKey: string | null;
  persistedIdentity: string | null;
  persistedIdentityKind: 'email' | 'name' | null;
  liveAccountKey: string | null;
  liveIdentity: string | null;
  liveIdentityKind: 'email' | 'name' | null;
  liveUsageIdentity: string | null;
  liveConflict: boolean;
  loggingIn: boolean;
  liveState: 'signed-in' | 'signed-out' | 'verify' | null;
  identityChangeSeq: number;
}

interface QuotaCacheKeyPayload {
  v: 4;
  epoch: number;
  engineGeneration: number;
  owner: string;
  providerId: string;
  pooled: boolean;
  reportsUsage: boolean;
  availability: string;
  suffixActive: boolean;
  accounts: QuotaCacheKeyAccount[];
}

export function readPluginEngineQuotaCacheKey(providerId: string): string {
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref || ref.hostProviderId !== undefined) return '';
  if (isAppSessionBoundaryPending()) return 'boundary';
  const owner = activeOwnerScopeKey();
  const engine = liveEngine(ref.engineKey);
  const pooled = Boolean(engine?.accounts?.methods.length);
  const pool = readPluginEnginePool(ref.engineKey);
  const state = runtime?.owner === owner ? runtime : undefined;
  const engineGeneration = state
    ? syncEngineGeneration(state, ref.engineKey)
    : (getPluginHarnessRegistry().engineGeneration?.(ref.engineKey) ?? 0);
  const liveOf = (accountId: string, account: PluginEngineAccountConfig) => {
    const snapshot = state?.status.get(accountKey(ref.engineKey, accountId));
    const conflict = hasConfirmedIdentityConflict(snapshot, account, ref.engineKey);
    if (!snapshot || snapshot.failed) {
      return {
        key: null,
        identity: null,
        kind: null as 'email' | 'name' | null,
        usageIdentity: null,
        conflict,
        liveState: null as QuotaCacheKeyAccount['liveState'],
      };
    }
    const status = snapshot.status;
    return {
      key: statusAccountKey(ref.engineKey, status) ?? null,
      identity: quotaIdentityDigest(displayIdentity(status)),
      kind: statusIdentityKind(status) ?? null,
      usageIdentity: exactDigest(usageSnapshotIdentity(ref.engineKey, status)),
      conflict,
      liveState: needsVerification(snapshot) ? 'verify' as const : (status?.state ?? null),
    };
  };
  const accounts: QuotaCacheKeyAccount[] = pool
    ? providerAccounts(pool, ref.suffix).map(account => {
      const live = liveOf(account.id, account);
      return {
        id: account.id,
        paused: account.paused,
        pending: Boolean(account.pendingRemoteExposureConfirmation),
        reloginKey: account.reloginAccountKey ?? null,
        reloginId: quotaIdentityDigest(account.reloginIdentity),
        reloginRequireEmail: account.reloginRequireEmail === true,
        persistedAccountKey: account.lastConfirmedAccountKey ?? null,
        persistedIdentity: quotaIdentityDigest(account.lastConfirmedIdentity),
        persistedIdentityKind: account.lastConfirmedIdentityKind ?? null,
        liveAccountKey: live.key,
        liveIdentity: live.identity,
        liveIdentityKind: live.kind,
        liveUsageIdentity: live.usageIdentity,
        liveConflict: live.conflict,
        loggingIn: Boolean(state && hasActiveLogin(state, ref.engineKey, account.id)),
        liveState: live.liveState,
        identityChangeSeq: state?.identityChangeSeq.get(accountKey(ref.engineKey, account.id)) ?? 0,
      };
    })
    : ref.suffix === null ? (() => {
      const live = liveOf('default', DEFAULT_PLUGIN_ENGINE_ACCOUNT);
      return [{
        id: 'default',
        paused: false,
        pending: false,
        reloginKey: null,
        reloginId: null,
        reloginRequireEmail: false,
        persistedAccountKey: null,
        persistedIdentity: null,
        persistedIdentityKind: null,
        liveAccountKey: live.key,
        liveIdentity: live.identity,
        liveIdentityKind: live.kind,
        liveUsageIdentity: live.usageIdentity,
        liveConflict: live.conflict,
        loggingIn: Boolean(state && hasActiveLogin(state, ref.engineKey, 'default')),
        liveState: live.liveState,
        identityChangeSeq: state?.identityChangeSeq.get(accountKey(ref.engineKey, 'default')) ?? 0,
      }];
    })() : [];
  const payload: QuotaCacheKeyPayload = {
    v: 4,
    epoch: state?.epoch ?? 0,
    engineGeneration,
    owner,
    providerId: ref.providerId,
    pooled,
    reportsUsage: Boolean(engine?.reportsUsage),
    availability: engine?.availability.state ?? 'missing',
    suffixActive: ref.suffix === null || Boolean(pool?.providers?.[ref.suffix]),
    accounts,
  };
  return JSON.stringify(payload);
}

function compatiblePersistedFill<T extends string>(
  before: T | null,
  after: T | null,
  beforeLive: T | null,
  afterLive: T | null,
): boolean {
  if (before === after) return true;
  if (before !== null) return false;
  return after !== null && after === afterLive && (beforeLive === null || beforeLive === after);
}

export function isPluginEngineQuotaCacheKeyCompatible(before: string, after: string): boolean {
  if (before === after) return true;
  try {
    const left = JSON.parse(before) as Partial<QuotaCacheKeyPayload>;
    const right = JSON.parse(after) as Partial<QuotaCacheKeyPayload>;
    if (left?.v !== 4 || right?.v !== 4) return false;
    if (
      (left.epoch !== right.epoch && left.epoch !== 0)
      || (left.engineGeneration ?? 0) !== (right.engineGeneration ?? 0)
      || left.owner !== right.owner
      || left.providerId !== right.providerId
      || left.pooled !== right.pooled
      || left.reportsUsage !== right.reportsUsage
      || left.availability !== right.availability
      || left.suffixActive !== right.suffixActive
      || !Array.isArray(left.accounts)
      || !Array.isArray(right.accounts)
      || left.accounts.length !== right.accounts.length
    ) {
      return false;
    }
    for (let i = 0; i < left.accounts.length; i += 1) {
      const a = left.accounts[i];
      const b = right.accounts[i];
      if (
        a.id !== b.id
        || a.paused !== b.paused
        || a.pending !== b.pending
        || a.reloginKey !== b.reloginKey
        || a.reloginId !== b.reloginId
        || a.reloginRequireEmail !== b.reloginRequireEmail
        || a.liveConflict !== b.liveConflict
        || a.loggingIn !== b.loggingIn
        || a.identityChangeSeq !== b.identityChangeSeq
        || !compatiblePersistedFill(a.persistedAccountKey, b.persistedAccountKey, a.liveAccountKey, b.liveAccountKey)
        || !compatiblePersistedFill(a.persistedIdentity, b.persistedIdentity, a.liveIdentity, b.liveIdentity)
        || !compatiblePersistedFill(a.persistedIdentityKind, b.persistedIdentityKind, a.liveIdentityKind, b.liveIdentityKind)
        || (a.liveAccountKey !== b.liveAccountKey && a.liveState !== null)
        || (a.liveIdentity !== b.liveIdentity && a.liveState !== null)
        || (a.liveIdentityKind !== b.liveIdentityKind && a.liveState !== null)
        || (a.liveUsageIdentity !== b.liveUsageIdentity && a.liveState !== null)
        || (a.liveState !== b.liveState && a.liveState !== null)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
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
  coolingScopes?: Record<string, number>;
  usage?: GhostHarnessUsage | null;
}

export function listPluginEnginePoolSources(providerId: string, model?: string): LocalPluginEngineAccountSource[] | null {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return null;
  const state = currentRuntime();
  const pool = effectivePluginEnginePool(ref.engineKey);
  const raw = providerAccounts(pool, ref.suffix);
  if (raw.length === 0) return [];
  const now = Date.now();
  return raw.map((account) => {
    const key = accountKey(ref.engineKey, account.id);
    const snapshot = state.status.get(key);
    const label = displayIdentity(snapshot?.status)?.trim() || account.lastConfirmedIdentity?.trim() || '';
    const fingerprint = snapshot?.status?.state === 'signed-in' && snapshot.status.fingerprint
      ? snapshot.status.fingerprint
      : undefined;
    const models = isStatusFresh(snapshot, now) && snapshot?.status?.state === 'signed-in' && Array.isArray(snapshot.status.models)
      ? new Set(snapshot.status.models)
      : undefined;
    const loggingIn = [...state.logins.values()].some((login) => login.engineKey === ref.engineKey && login.accountId === account.id);
    const admissible = !account.paused && !loggingIn && admissibleFor(snapshot, account, ref.engineKey)
      && (model === undefined || offersModel(snapshot, model));
    const scopes = currentCooling(state.cooling.get(key), now);
    const coolingScopes = Object.keys(scopes).length > 0 ? scopes : undefined;
    const usage = state.usage.get(key)?.usage ?? null;
    return {
      id: account.id,
      label,
      ...(fingerprint ? { accountKey: fingerprint } : {}),
      paused: account.paused,
      usable: admissible && (model === undefined || !accountBlocked(state, ref.engineKey, account, model)),
      admissible,
      running: state.running.get(key)?.size ?? 0,
      ...(models ? { supportedModelIds: models } : {}),
      ...(coolingScopes ? { coolingScopes } : {}),
      ...(usage ? { usage } : {}),
    };
  });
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

function canReusePassiveStatus(
  snapshot: StatusSnapshot | undefined,
  account: PluginEngineAccountConfig,
  engineKey: string,
  now: number,
): boolean {
  return !!snapshot && !snapshot.failed
    && signedInFor(snapshot, account, engineKey)
    && !needsVerification(snapshot)
    && !hasConfirmedIdentityConflict(snapshot, account, engineKey)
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
    const reusePassive = passive && !state.statusFlights.has(key)
      && canReusePassiveStatus(snapshot, account, ref.engineKey, now);
    const statusFresh = background
      ? isBackgroundStatusFresh(state, key, snapshot, now)
      : reusePassive || isStatusFresh(snapshot, now);
    if (!snapshot || !statusFresh) {
      if (!options?.cachedOnly && (legacy.length || catalog?.pending || hasCachedPluginAccountModels(key)) && liveEngine(ref.engineKey)?.availability.state === 'available') {
        const refresh = state.statusFlights.get(key)
          ?? readStatus(state, ref, account.id, false, ALWAYS_WRITABLE, background ? 'background' : passive ? 'passive' : 'foreground');
        if (pending) pending.push(refresh);
        else void refresh.catch(() => undefined);
      }
      if (!snapshot && !account.reloginIdentity && legacy.length) return legacy;
      if (!snapshot || pending || !options?.allowStale) continue;
    }
    if (!admissibleFor(snapshot, account, ref.engineKey) || snapshot.lastKnownSignedOut) continue;
    const supported = reportedModelSet(snapshot.status);
    const cached = catalog?.key && !snapshot.failed ? getCachedPluginHarnessModels(catalog.key) : [];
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
  options?: { background?: boolean },
): Promise<void> {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return;
  const state = currentRuntime();
  if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
  const pool = effectivePluginEnginePool(ref.engineKey);
  const now = Date.now();
  const reportsUsage = Boolean(liveEngine(ref.engineKey)?.reportsUsage);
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
      const usageStale = reportsUsage
        && !(background && (blocksUsage(snapshot) || !isStatusAdmissibleForUsage(ref.engineKey, account.id, snapshot)))
        && !isUsageFresh(state.usage.get(key), now);
      return statusStale || usageStale;
    })
    .map((account) => readStatusThenUsage(
      state, ref, account.id, false, false, false, reportsUsage, ALWAYS_WRITABLE, background ? 'background' : 'foreground',
    ).catch(() => undefined));
  if (reads.length === 0) return;
  await Promise.all(reads);
}

export interface LocalPluginEngineCandidateProbeOptions {
  mode?: 'cached' | 'budget' | 'wait';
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
      if (statusFresh && (!admissibleFor(snapshot, account, latestRef.engineKey) || (model !== undefined && !offersModel(snapshot, model)))) {
        return 'blocked';
      }
      if (statusFresh && usageFresh) {
        return admissibleFor(snapshot, account, latestRef.engineKey) && (model === undefined || (offersModel(snapshot, model) && !usageLimited))
          ? 'usable'
          : 'blocked';
      }
      if (afterBudget) {
        if (admissibleFor(snapshot, account, latestRef.engineKey) && (model === undefined || (offersModel(snapshot, model) && !usageLimited))) {
          return 'usable';
        }
        return 'probe';
      }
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
    const read = statusFresh
      ? readUsage(state, ref, id)
      : readStatusThenUsage(state, ref, id, false, false, false, !usageFresh);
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

const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function statusAccountKey(
  engineKey: string,
  status: GhostHarnessAccountStatus | null | undefined,
): string | undefined {
  const fingerprint = status?.state === 'signed-in' ? status.fingerprint?.trim() : '';
  if (!fingerprint) return undefined;
  const sep = engineKey.lastIndexOf(':');
  if (sep <= 0 || sep >= engineKey.length - 1) return undefined;
  return pluginAccountKey({ engineKey, ghostId: engineKey.slice(0, sep), harnessId: engineKey.slice(sep + 1) }, fingerprint);
}

function statusIdentityKind(status: GhostHarnessAccountStatus | null | undefined): 'email' | 'name' | undefined {
  if (status?.state !== 'signed-in') return undefined;
  if (status.identity?.email?.trim()) return 'email';
  return status.identity?.name?.trim() || status.identity?.detail?.trim() ? 'name' : undefined;
}

function usageSnapshotIdentity(
  engineKey: string,
  status: GhostHarnessAccountStatus | null | undefined,
): string | null {
  if (status?.state !== 'signed-in' || status.verification) return null;
  const accountKeyDigest = statusAccountKey(engineKey, status) ?? '';
  const email = status.identity?.email?.trim().toLowerCase() ?? '';
  const name = status.identity?.name?.trim() ?? '';
  const detail = status.identity?.detail?.trim() ?? '';
  const kind = statusIdentityKind(status) ?? '';
  return JSON.stringify([accountKeyDigest, kind, email, name, detail]);
}

function usagePersistKey(engineKey: string, accountId: string, identity: string | null): string {
  if (!identity) return usagePersistenceKey('plugin-pool-usage', [engineKey, accountId]);
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return usagePersistenceKey('plugin-pool-usage', [engineKey, accountId, digest]);
}

const ALWAYS_WRITABLE = () => true;

function clearPersistedUsageForIdentities(
  state: RuntimeState,
  engineKey: string,
  accountId: string,
  identities: readonly (string | null | undefined)[],
  canWrite: () => boolean = ALWAYS_WRITABLE,
): void {
  if (!canWrite()) return;
  const keys = new Set<string>([usagePersistenceKey('plugin-pool-usage', [engineKey, accountId])]);
  for (const identity of identities) {
    if (identity) keys.add(usagePersistKey(engineKey, accountId, identity));
  }
  const isCurrent = () => runtime === state && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  for (const persistKey of keys) {
    void writePersistedUsageSnapshot(persistKey, null, { isCurrent, canWrite });
  }
}

function isPoolMember(engineKey: string, accountId: string): boolean {
  return effectivePluginEnginePool(engineKey).accounts.some(entry => entry.id === accountId);
}

function invalidatePoolAccountUsage(state: RuntimeState, engineKey: string, accountId: string): void {
  const key = accountKey(engineKey, accountId);
  const snapshot = state.status.get(key);
  clearPersistedUsageForIdentities(state, engineKey, accountId, [
    snapshot?.lastKnownUsageIdentity,
    state.usage.get(key)?.identity,
  ]);
  state.usageEpoch.set(key, (state.usageEpoch.get(key) ?? 0) + 1);
  state.usageFlights.delete(key);
  state.usage.delete(key);
}

function confirmedIdentityPatch(
  engineKey: string,
  status: GhostHarnessAccountStatus | null | undefined,
): Pick<PluginEngineAccountConfig, 'lastConfirmedIdentity' | 'lastConfirmedAccountKey' | 'lastConfirmedIdentityKind'> {
  const identity = displayIdentity(status)?.trim();
  const accountKeyDigest = statusAccountKey(engineKey, status);
  const identityKind = identity ? statusIdentityKind(status) : undefined;
  return {
    ...(identity ? { lastConfirmedIdentity: identity } : {}),
    ...(accountKeyDigest ? { lastConfirmedAccountKey: accountKeyDigest } : {}),
    ...(identityKind ? { lastConfirmedIdentityKind: identityKind } : {}),
  };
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
  canWrite: () => boolean = ALWAYS_WRITABLE,
  cadence: StatusReadCadence = 'foreground',
): Promise<StatusSnapshot> {
  const engineGenAtStart = syncEngineGeneration(state, ref.engineKey);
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
    if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()
      || syncEngineGeneration(state, ref.engineKey) !== engineGenAtStart) {
      return { status: null, failed: true, at: 0, requestedAt };
    }
    const current = state.statusFlights.get(key);
    if (current !== read) return current ?? state.status.get(key) ?? snapshot;
    snapshot.at = Date.now();
    const previous = state.status.get(key);
    const status = snapshot.status;
    const poolAccount = effectivePluginEnginePool(ref.engineKey).accounts.find(entry => entry.id === accountId);
    if (snapshot.failed) {
      snapshot.lastKnownSignedOut = previous?.status?.state === 'signed-out' || previous?.lastKnownSignedOut;
      snapshot.lastKnownNeedsVerification = needsVerification(previous) || previous?.lastKnownNeedsVerification;
      snapshot.lastKnownIdentityConflict = previous?.lastKnownIdentityConflict === true
        || (poolAccount ? hasConfirmedIdentityConflict(previous, poolAccount, ref.engineKey) : false);
      snapshot.lastKnownIdentity = extractKnownIdentity(previous?.status) ?? previous?.lastKnownIdentity;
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
      if (status?.state === 'signed-in') {
        snapshot.lastKnownIdentity = extractKnownIdentity(status) ?? previous?.lastKnownIdentity;
        if (!status.verification && status.plan && status.identity?.email?.trim()) {
          snapshot.confirmedPlan = { email: status.identity.email, plan: status.plan };
        }
      }
    }
    const priorLogin = previous?.quotaLogin;
    const reportedIdentity = quotaAccountIdentity(snapshot.status);
    snapshot.quotaLogin = snapshot.failed || (reportedIdentity && priorLogin?.identity === reportedIdentity)
      ? priorLogin : reportedIdentity ? { identity: reportedIdentity } : undefined;
    const prevUsageId = previous?.lastKnownUsageIdentity ?? usageSnapshotIdentity(ref.engineKey, previous?.status);
    const nextUsageId = usageSnapshotIdentity(ref.engineKey, snapshot.status);
    snapshot.lastKnownUsageIdentity = snapshot.failed ? prevUsageId : nextUsageId;
    const usageIdentityChanged = !snapshot.failed && prevUsageId !== null && prevUsageId !== nextUsageId;
    const identityChanged = priorLogin !== snapshot.quotaLogin;
    if (identityChanged && priorLogin) priorLogin.recent = undefined;
    const catalog = state.modelCatalogs.get(key);
    const previousKey = catalog?.key;
    if (status?.state === 'signed-in') {
      const identity = reportedIdentity ?? displayIdentity(status)?.trim().toLowerCase();
      const digest = createHash('sha256').update(JSON.stringify([accountId, identity])).digest('hex');
      const catalogKey = `${key}|${digest}`;
      if (catalog && !previousKey && !needsVerification(snapshot) && !hasActiveLogin(state, ref.engineKey, accountId)) {
        catalog.key = catalogKey;
      } else if (previousKey !== catalogKey) {
        state.modelCatalogs.set(key, { key: catalogKey });
      }
    } else if (!snapshot.failed) {
      state.modelCatalogs.delete(key);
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
    if (canWrite() && !snapshot.failed && snapshot.confirmedPlan && poolAccount && signedInFor(snapshot, poolAccount, ref.engineKey)) {
      const { email, plan } = snapshot.confirmedPlan;
      snapshot.capacityPlan = reconcilePluginCapacityPlan(ref.engineKey, accountId, email, plan, snapshot.at, canWrite);
    }
    const admissibilityChanged = poolAccount
      ? admissibleFor(previous, poolAccount, ref.engineKey) !== admissibleFor(snapshot, poolAccount, ref.engineKey)
        || hasConfirmedIdentityConflict(previous, poolAccount, ref.engineKey) !== hasConfirmedIdentityConflict(snapshot, poolAccount, ref.engineKey)
      : (previous ? previous.status?.state !== snapshot.status?.state || previous.failed !== snapshot.failed : snapshot.status?.state === 'signed-in');
    if (
      admissibilityChanged
      || catalogChanged
      || (previousKey && !isStatusFresh(previous, snapshot.at))
      || usageIdentityChanged
      || previous?.capacityPlan !== snapshot.capacityPlan
      || (previous !== undefined && (previous.status?.state !== snapshot.status?.state || previous.failed !== snapshot.failed))
      || needsVerification(previous) !== needsVerification(snapshot)
      || !sameReportedModels(previous?.status, snapshot.status)
    )
      changed(ref.engineKey);
    else if (previous && identityChanged) quotaModelsChanged();
    const cachedUsage = state.usage.get(key);
    const hadUsage = !!(cachedUsage?.usage || cachedUsage?.lastQuota);
    const identityTransitioned = usageIdentityChanged
      || (previous?.status?.state === 'signed-in' && !blocksUsage(previous) && blocksUsage(snapshot))
      || ((blocksUsage(previous) || previous?.lastKnownSignedOut === true || previous?.lastKnownNeedsVerification === true)
        && !snapshot.failed && !blocksUsage(snapshot) && nextUsageId !== null);
    if (identityTransitioned) {
      state.identityChangeSeq.set(key, (state.identityChangeSeq.get(key) ?? 0) + 1);
    }
    const activeUsageFlight = state.usageFlights.get(key);
    if (snapshot.failed && (activeUsageFlight !== undefined || (state.directUsageFlights.get(key) ?? 0) > 0)) {
      state.unscopedUsageDirty.add(key);
    }
    const identityResolvedFromUnknown = !snapshot.failed && nextUsageId !== null && prevUsageId === null
      && (activeUsageFlight !== undefined || cachedUsage !== undefined || previous?.status?.state === 'signed-out'
        || previous?.lastKnownSignedOut === true || previous?.failed === true);
    const cachedUsageMismatch = !snapshot.failed && cachedUsage !== undefined
      && (cachedUsage.identity ?? null) !== nextUsageId;
    const flightIdentityMismatch = !snapshot.failed && nextUsageId !== null
      && activeUsageFlight !== undefined && activeUsageFlight.identityAtStart !== nextUsageId;
    const dirtyUnscopedUsage = !snapshot.failed && nextUsageId !== null && state.unscopedUsageDirty.has(key);
    let usageInvalidated = false;
    const invalidateUsage = () => {
      if (usageInvalidated) return;
      usageInvalidated = true;
      state.usageEpoch.set(key, (state.usageEpoch.get(key) ?? 0) + 1);
      state.usageFlights.delete(key);
      state.unscopedUsageDirty.delete(key);
      invalidateAccountHarnessUsage(ref, accountId);
    };
    const coldSignedIn = (!previous || previous.failed) && status?.state === 'signed-in';
    const baseline = poolAccount?.lastConfirmedIdentity?.trim().toLowerCase();
    const reported = displayIdentity(status)?.trim().toLowerCase();
    const coldMismatch = coldSignedIn && (baseline && reported
      ? baseline !== reported
      : !reported || canReadPersistedUsageSnapshots());
    if (blocksUsage(snapshot) && (!previous || hadUsage || (previous?.status?.state === 'signed-in' && !blocksUsage(previous)))) {
      invalidateUsage();
      if (!previous || hadUsage || prevUsageId !== null || cachedUsage !== undefined) {
        clearPersistedUsageForIdentities(state, ref.engineKey, accountId, [prevUsageId, cachedUsage?.identity], canWrite);
      }
      if (hadUsage) {
        state.usage.set(key, { usage: null, at: Date.now(), identity: null });
        changed(ref.engineKey, 'usage');
      }
    } else if (blocksUsage(snapshot) && activeUsageFlight !== undefined) {
      if (needsVerification(snapshot) || activeUsageFlight.identityAtStart !== null) {
        invalidateUsage();
      } else {
        state.usageEpoch.set(key, (state.usageEpoch.get(key) ?? 0) + 1);
        state.usageFlights.delete(key);
      }
    } else if (coldMismatch || usageIdentityChanged || identityResolvedFromUnknown || cachedUsageMismatch
      || flightIdentityMismatch || dirtyUnscopedUsage) {
      invalidateUsage();
      state.usage.delete(key);
      clearPersistedUsageForIdentities(state, ref.engineKey, accountId, [prevUsageId, cachedUsage?.identity], canWrite);
      if (hadUsage) changed(ref.engineKey, 'usage');
    }
    if ((needsVerification(previous) || previous?.lastKnownNeedsVerification === true)
      && !needsVerification(snapshot) && snapshot.status?.state === 'signed-in') {
      invalidateUsage();
      void (async () => {
        await state.usageFlights.get(key)?.complete.catch(() => {});
        const current = state.status.get(key);
        if (
          runtime !== state
          || state.owner !== activeOwnerScopeKey()
          || isAppSessionBoundaryPending()
          || syncEngineGeneration(state, ref.engineKey) !== engineGenAtStart
          || current?.status?.state !== 'signed-in'
          || blocksUsage(current)
          || !isStatusAdmissibleForUsage(ref.engineKey, accountId, current)
        ) return;
        invalidatePluginHarnessUsage(ref.engineKey, dirOf(ref, accountId));
        await readUsage(state, ref, accountId, true, false, canWrite);
      })().catch(() => {});
    }
    const identity = displayIdentity(snapshot.status);
    if (canWrite() && snapshot.status?.state === 'signed-in' && (identity || snapshot.status.fingerprint?.trim()
      || (poolAccount && !needsVerification(snapshot) && hasConfirmedIdentityConflict(snapshot, poolAccount, ref.engineKey)))) {
      void rememberIdentity(state, ref.engineKey, accountId, snapshot.status, canWrite);
    }
    return snapshot;
  });
  state.statusFlights.set(key, read);
  void read.finally(() => { if (state.statusFlights.get(key) === read) state.statusFlights.delete(key); }).catch(() => {});
  return read;
}

async function rememberIdentity(
  state: RuntimeState,
  engineKey: string,
  accountId: string,
  status: GhostHarnessAccountStatus,
  canWrite: () => boolean = ALWAYS_WRITABLE,
): Promise<void> {
  if (!canWrite() || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || hasActiveLogin(state, engineKey, accountId)) return;
  const identity = displayIdentity(status)?.trim();
  const nextKey = statusAccountKey(engineKey, status);
  const identityKind = identity ? statusIdentityKind(status) : undefined;
  const pool = readPluginEnginePool(engineKey)
    ?? (accountId === 'default' && liveEngine(engineKey)?.accounts?.methods.length ? effectivePluginEnginePool(engineKey) : null);
  const account = pool?.accounts.find(entry => entry.id === accountId);
  if (!account || (!identity && !nextKey && !account.lastConfirmedAccountKey)) return;
  const classifyConflict = (entry: PluginEngineAccountConfig) => {
    const keyConflict = Boolean(entry.lastConfirmedAccountKey && (!nextKey ? !status.verification : entry.lastConfirmedAccountKey !== nextKey));
    const emailDowngrade = Boolean(accountExpectsEmail(entry) && !status.identity?.email?.trim());
    const explicitEmailDowngrade = emailDowngrade && Boolean(identity);
    return { keyConflict, emailDowngrade, explicitEmailDowngrade, conflict: keyConflict || explicitEmailDowngrade };
  };
  const needsUpdate = (entry: PluginEngineAccountConfig) => {
    if (entry.pendingRemoteExposureConfirmation === true) return false;
    const reloginIdMismatch = Boolean(entry.reloginIdentity && (!identity || entry.reloginIdentity.toLowerCase() !== identity.toLowerCase()));
    const reloginKeyMismatch = Boolean(entry.reloginAccountKey && (!nextKey || entry.reloginAccountKey !== nextKey));
    const reloginEmailMismatch = Boolean(entry.reloginRequireEmail && !status.identity?.email?.trim());
    if (reloginIdMismatch || reloginKeyMismatch || reloginEmailMismatch) return false;
    const { emailDowngrade, explicitEmailDowngrade, conflict } = classifyConflict(entry);
    if (conflict) {
      return Boolean(
        (entry.lastConfirmedAccountKey && entry.reloginAccountKey !== entry.lastConfirmedAccountKey)
        || (entry.lastConfirmedIdentity && entry.reloginIdentity !== entry.lastConfirmedIdentity)
        || (explicitEmailDowngrade && entry.lastConfirmedIdentity && entry.reloginRequireEmail !== true),
      );
    }
    if (emailDowngrade) return false;
    const canUpdateKey = Boolean(nextKey && !entry.lastConfirmedAccountKey);
    const canUpdateId = Boolean(identity
      && (entry.lastConfirmedIdentity !== identity
        || (identityKind === 'email' && entry.lastConfirmedIdentityKind === 'name')));
    const clearsRelogin = Boolean(entry.reloginAccountKey || entry.reloginRequireEmail
      || (entry.reloginIdentity && entry.lastConfirmedIdentity !== identity));
    return canUpdateKey || canUpdateId || clearsRelogin;
  };
  if (!needsUpdate(account)) return;
  try {
    await updatePluginEnginePool(engineKey, current => {
      if (hasActiveLogin(state, engineKey, accountId)) return current;
      const latest = current.accounts.find(entry => entry.id === accountId);
      if (!latest || !needsUpdate(latest)) return current;
      const { explicitEmailDowngrade, conflict } = classifyConflict(latest);
      if (conflict) {
        return {
          ...current,
          accounts: current.accounts.map(entry => entry.id !== accountId ? entry : {
            ...entry,
            ...(entry.lastConfirmedAccountKey ? { reloginAccountKey: entry.lastConfirmedAccountKey } : {}),
            ...(entry.lastConfirmedIdentity ? { reloginIdentity: entry.lastConfirmedIdentity } : {}),
            ...(explicitEmailDowngrade && entry.lastConfirmedIdentity ? { reloginRequireEmail: true as const } : {}),
          }),
        };
      }
      return {
        ...current,
        accounts: current.accounts.map(entry => entry.id !== accountId ? entry : {
          ...entry,
          ...(identity ? { lastConfirmedIdentity: identity, ...(identityKind ? { lastConfirmedIdentityKind: identityKind } : {}) } : {}),
          ...(!entry.lastConfirmedAccountKey && nextKey ? { lastConfirmedAccountKey: nextKey } : {}),
          ...(entry.reloginIdentity && (entry.reloginAccountKey || entry.reloginRequireEmail || entry.lastConfirmedIdentity !== identity)
            ? { reloginIdentity: undefined } : {}),
          ...(entry.reloginAccountKey ? { reloginAccountKey: undefined } : {}),
          ...(entry.reloginRequireEmail ? { reloginRequireEmail: undefined } : {}),
        }),
      };
    }, {
      assertWritable: () => {
        assertOwner(state);
        if (!canWrite()) throw new Error('Subscription accounts read-only');
      },
    });
  } catch (error) {
    if (canWrite()) log.warn('plugin engine accounts: saving identity failed', { error: error instanceof Error ? error.name : typeof error });
  }
}

function isStatusAdmissibleForUsage(
  engineKey: string,
  accountId: string,
  snapshot: StatusSnapshot | undefined,
): boolean {
  const poolAccount = effectivePluginEnginePool(engineKey).accounts.find(entry => entry.id === accountId);
  return !poolAccount || (!hasConfirmedIdentityConflict(snapshot, poolAccount, engineKey)
    && !(hasReloginRequirement(poolAccount) && !signedInFor(snapshot, poolAccount, engineKey)));
}

async function readStatusWithBudget(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  canWrite: () => boolean = ALWAYS_WRITABLE,
  force: boolean | 'retry' = false,
  cadence: StatusReadCadence = 'foreground',
): Promise<void> {
  const read = readStatus(state, ref, accountId, force, canWrite, cadence).catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([read, new Promise<void>(resolve => { timer = setTimeout(resolve, SELECTION_READ_BUDGET_MS); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readStatusThenUsage(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  forceStatus: boolean | 'retry' = false,
  forceUsage: boolean | 'usage-only' = false,
  firstReading = false,
  includeUsage = true,
  canWrite: () => boolean = ALWAYS_WRITABLE,
  statusCadence: StatusReadCadence = 'foreground',
): Promise<unknown> {
  const key = accountKey(ref.engineKey, accountId);
  const current = state.status.get(key);
  const now = Date.now();
  const statusFresh = statusCadence === 'background'
    ? isBackgroundStatusFresh(state, key, current, now)
    : statusCadence === 'passive' && current?.failed
      ? isBackgroundStatusFresh(state, key, current, now)
      : isStatusFresh(current, now);
  const statusKnown = Boolean(current && !current.failed && !blocksUsage(current)
    && current.status?.state === 'signed-in' && statusFresh
    && isStatusAdmissibleForUsage(ref.engineKey, accountId, current));
  if (statusKnown && !forceStatus) {
    return Promise.all([
      readStatus(state, ref, accountId, forceStatus, canWrite, statusCadence),
      includeUsage ? readUsage(state, ref, accountId, forceUsage, firstReading, canWrite) : Promise.resolve(null),
    ]);
  }
  return (async () => {
    const snapshot = await readStatus(state, ref, accountId, forceStatus, canWrite, statusCadence);
    if (!includeUsage || blocksUsage(snapshot)) return null;
    if (snapshot.failed && accountId !== 'default') return null;
    if (!isStatusAdmissibleForUsage(ref.engineKey, accountId, snapshot)) return null;
    return readUsage(state, ref, accountId, forceUsage, firstReading, canWrite);
  })();
}

interface UsageReadOutcome {
  usage: GhostHarnessUsage | null;
  failed: boolean;
}

async function readUsageOutcome(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  force: boolean | 'usage-only' = false,
  firstReading = force === 'usage-only',
  canWrite: () => boolean = ALWAYS_WRITABLE,
  treatAsActive = false,
): Promise<UsageReadOutcome> {
  const engineGenAtStart = syncEngineGeneration(state, ref.engineKey);
  const engineAtStart = liveEngine(ref.engineKey);
  if (!engineAtStart?.reportsUsage) return { usage: null, failed: false };
  const pooledAtStart = Boolean(engineAtStart.accounts?.methods.length);
  const key = accountKey(ref.engineKey, accountId);
  const epochAtStart = state.usageEpoch.get(key) ?? 0;
  const isUsageContextCurrent = () => runtime === state
    && state.owner === activeOwnerScopeKey()
    && !isAppSessionBoundaryPending()
    && syncEngineGeneration(state, ref.engineKey) === engineGenAtStart
    && (state.usageEpoch.get(key) ?? 0) === epochAtStart
    && Boolean(liveEngine(ref.engineKey)?.accounts?.methods.length) === pooledAtStart;
  const snapshotAtStart = state.status.get(key);
  const identityAtStart = snapshotAtStart && !snapshotAtStart.failed && isStatusFresh(snapshotAtStart, Date.now())
    ? usageSnapshotIdentity(ref.engineKey, snapshotAtStart.status)
    : null;
  const persistKey = identityAtStart !== null && identityAtStart !== ANONYMOUS_USAGE_IDENTITY
    ? usagePersistKey(ref.engineKey, accountId, identityAtStart)
    : null;
  const existingCached = state.usage.get(key);
  let matchedCached = existingCached && (existingCached.identity ?? null) === identityAtStart ? existingCached : undefined;
  if (!matchedCached && epochAtStart === 0 && persistKey && canReadPersistedUsageSnapshots()) {
    const persisted = await readPersistedUsageSnapshot<GhostHarnessUsage>(persistKey, {
      validate: (value) => parseGhostHarnessUsage(value) ?? null,
    });
    if (!isUsageContextCurrent()) return { usage: null, failed: false };
    const snapAfterPersist = state.status.get(key);
    const identityAfterPersist = snapAfterPersist && !snapAfterPersist.failed
      ? usageSnapshotIdentity(ref.engineKey, snapAfterPersist.status)
      : null;
    if (identityAfterPersist !== identityAtStart) return { usage: null, failed: false };
    const currentCached = state.usage.get(key);
    matchedCached = currentCached && (currentCached.identity ?? null) === identityAtStart ? currentCached : undefined;
    if (!matchedCached && persisted && !blocksUsage(snapAfterPersist)) {
      matchedCached = { usage: persisted.data, at: persisted.savedAt, timedOut: false, identity: identityAfterPersist };
      state.usage.set(key, matchedCached);
    }
  }
  if (!force && matchedCached && Date.now() - matchedCached.at < USAGE_FRESH_MS) return { usage: matchedCached.usage, failed: false };
  const flight = state.usageFlights.get(key);
  if (flight && flight.identityAtStart !== null && flight.identityAtStart === identityAtStart
    && flight.engineGenAtStart === engineGenAtStart) {
    const usage = await (firstReading ? flight.firstReading : flight.complete);
    return { usage, failed: flight.failed === true };
  }
  const firstPreview = Promise.withResolvers<GhostHarnessUsage>();
  const planAtRequest = snapshotAtStart?.capacityPlan;
  let pendingFlight: { failed?: boolean } | undefined;
  const read = (async () => {
    let timedOut = false;
    let failed = false;
    let usage: GhostHarnessUsage | null = null;
    let probeResult: GhostHarnessUsage | null | undefined;
    let probeStartedAtMs = 0;
    try {
      if (identityAtStart === null) state.unscopedUsageDirty.add(key);
      usage = await readPluginHarnessUsage(ref.engineKey, dirOf(ref, accountId), {
        force: Boolean(force),
        ...(treatAsActive ? { treatAsActive: true } : {}),
        onWorkerFailure: () => { failed = true; },
        onTimeout: () => { timedOut = true; },
        onPreview: value => {
          if (!isUsageContextCurrent() || blocksUsage(state.status.get(key))) return;
          const snapNow = state.status.get(key);
          const currentIdentity = snapNow && !snapNow.failed ? usageSnapshotIdentity(ref.engineKey, snapNow.status) : null;
          if (currentIdentity !== identityAtStart) return;
          const current = state.usageFlights.get(key);
          if (!current || current.identityAtStart !== identityAtStart || current.engineGenAtStart !== engineGenAtStart) return;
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
      usage = matchedCached?.usage ?? null;
    }
    const probedAt = Date.now();
    if (force !== 'usage-only' && probeResult !== undefined && isUsageContextCurrent()) {
      await state.statusFlights.get(key)?.catch(() => {});
      const snapshot = state.status.get(key);
      if (
        isUsageContextCurrent()
        && snapshot
        && !snapshot.failed
        && snapshot.status?.state === 'signed-in'
        && snapshot.requestedAt <= probedAt
        && (probeResult === null) !== needsVerification(snapshot)
      ) {
        await readStatus(state, ref, accountId, true, canWrite);
      }
    }
    if (!isUsageContextCurrent()) return null;
    const readAt = Date.now();
    const snapshotAtEnd = state.status.get(key);
    const statusFreshAtEnd = Boolean(snapshotAtEnd && !snapshotAtEnd.failed && isStatusFresh(snapshotAtEnd, readAt));
    const rawIdentityAtEnd = snapshotAtEnd && !snapshotAtEnd.failed
      ? usageSnapshotIdentity(ref.engineKey, snapshotAtEnd.status)
      : null;
    const identityAtEnd = identityAtStart === null && !statusFreshAtEnd ? null : rawIdentityAtEnd;
    if (identityAtEnd !== identityAtStart) return null;
    if (!statusFreshAtEnd) state.unscopedUsageDirty.add(key);
    if (blocksUsage(snapshotAtEnd)) {
      usage = null;
      timedOut = false;
      failed = false;
    }
    if (failed && usage === null) usage = matchedCached?.usage ?? null;
    const previousUsage = state.usage.get(key)?.usage ?? null;
    const lastQuota = usage || blocksUsage(snapshotAtEnd) ? undefined : lastPluginQuota(matchedCached);
    state.usage.set(key, {
      ...(failed ? { failed: true } : {}),
      ...(lastQuota ? { lastQuota } : {}),
      usage,
      at: failed ? (matchedCached?.at ?? 0) : readAt,
      timedOut,
      identity: statusFreshAtEnd ? identityAtStart : null,
    });
    if (!failed && !lastQuota && persistKey && canWrite() && statusFreshAtEnd && !blocksUsage(snapshotAtEnd)
      && isStatusAdmissibleForUsage(ref.engineKey, accountId, snapshotAtEnd)) {
      void writePersistedUsageSnapshot(persistKey, routableHarnessUsage(usage) ?? null, {
        isCurrent: () => runtime === state && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()
          && matchesEngineGeneration(state, ref.engineKey, engineGenAtStart)
          && (state.usageEpoch.get(key) ?? 0) === epochAtStart
          && Boolean(liveEngine(ref.engineKey)?.accounts?.methods.length) === pooledAtStart,
        canWrite,
      });
    }
    if (!failed && usage && canWrite() && statusFreshAtEnd && !blocksUsage(snapshotAtEnd)
      && isStatusAdmissibleForUsage(ref.engineKey, accountId, snapshotAtEnd)
      && snapshotAtEnd?.capacityPlan === planAtRequest
      && (!planAtRequest || (usage === probeResult && probeStartedAtMs > planAtRequest.changedAtMs))) {
      observePluginEngineCapacityQuota(ref.engineKey, accountId, usage, readAt, undefined, planAtRequest, canWrite);
    }
    if (!!matchedCached?.timedOut !== timedOut || JSON.stringify(previousUsage) !== JSON.stringify(usage)) changed(ref.engineKey, 'usage');
    if (usage && probeResult && canWrite()) reconcileCoolingWithUsage(state, ref.engineKey, accountId, probeResult, readAt, canWrite);
    if (pendingFlight) pendingFlight.failed = failed;
    return usage;
  })();
  const pending = {
    complete: read,
    firstReading: Promise.race([read, firstPreview.promise]),
    identityAtStart,
    engineGenAtStart,
    failed: false,
  };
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
  canWrite: () => boolean = ALWAYS_WRITABLE,
  treatAsActive = false,
): Promise<GhostHarnessUsage | null> {
  return (await readUsageOutcome(state, ref, accountId, force, firstReading, canWrite, treatAsActive)).usage;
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

async function readReserveUsage(
  state: RuntimeState, ref: PluginEngineProviderRef, accountId: string, reservePercent: number, canWrite = ALWAYS_WRITABLE,
): Promise<void> {
  const read = (force: boolean) => pluginEngineHasAccountPool(ref.engineKey)
    ? readStatusThenUsage(state, ref, accountId, false, force, false, true, canWrite)
    : readUsage(state, ref, accountId, force, false, canWrite);
  await read(false);
  if (reservePercent > 0 && runtime === state && pluginQuotaUnreadable(state, ref.engineKey, accountId, Date.now()))
    await read(true);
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
  canWrite: () => boolean = ALWAYS_WRITABLE,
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
  if (canWrite()) {
    if (canWrite === ALWAYS_WRITABLE) void clearPluginEngineAccountCooling(engineKey, accountId, cleared);
    else void clearPluginEngineAccountCooling(engineKey, accountId, cleared, canWrite);
  }
  changed(engineKey);
}

function needsVerification(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot?.status?.state === 'signed-in' && !!snapshot.status.verification;
}

function isKnownSignedOut(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot?.status?.state === 'signed-out' || (snapshot?.failed === true && snapshot.lastKnownSignedOut === true);
}

function isKnownNeedsVerification(snapshot: StatusSnapshot | undefined): boolean {
  return needsVerification(snapshot) || (snapshot?.failed === true && snapshot.lastKnownNeedsVerification === true);
}

function blocksUsage(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot?.status?.state === 'signed-out' || needsVerification(snapshot);
}

function accountExpectsEmail(account: PluginEngineAccountConfig): boolean {
  if (account.reloginRequireEmail === true || account.lastConfirmedIdentityKind === 'email') return true;
  return account.lastConfirmedIdentityKind === undefined
    && Boolean(account.lastConfirmedIdentity && LOOKS_LIKE_EMAIL.test(account.lastConfirmedIdentity));
}

function reloginExpectsEmail(account: PluginEngineAccountConfig): boolean {
  if (account.reloginRequireEmail === true) return true;
  if (!account.reloginIdentity) return false;
  if (account.lastConfirmedIdentityKind === 'email') return true;
  return account.lastConfirmedIdentityKind === undefined && LOOKS_LIKE_EMAIL.test(account.reloginIdentity);
}

function hasReloginRequirement(account: PluginEngineAccountConfig): boolean {
  return Boolean(account.reloginIdentity || account.reloginAccountKey || account.reloginRequireEmail);
}

function hasVerifiableConfirmedIdentity(account: PluginEngineAccountConfig): boolean {
  return Boolean(account.lastConfirmedAccountKey || accountExpectsEmail(account));
}

function hasConfirmedIdentityConflict(
  snapshot: StatusSnapshot | undefined,
  account: PluginEngineAccountConfig,
  engineKey: string,
): boolean {
  if (snapshot?.lastKnownIdentityConflict === true) return true;
  if (!snapshot || snapshot.failed || snapshot.status?.state !== 'signed-in') return false;
  if (account.lastConfirmedAccountKey) {
    const liveKey = statusAccountKey(engineKey, snapshot.status);
    if (!liveKey ? !needsVerification(snapshot) : liveKey !== account.lastConfirmedAccountKey) return true;
  }
  if (accountExpectsEmail(account) && Boolean(displayIdentity(snapshot.status)) && !snapshot.status.identity?.email?.trim()) {
    return true;
  }
  return false;
}

function signedInFor(
  snapshot: StatusSnapshot | undefined,
  account: PluginEngineAccountConfig,
  engineKey: string,
): boolean {
  if (snapshot?.status?.state !== 'signed-in') return false;
  if (account.reloginAccountKey) {
    const key = statusAccountKey(engineKey, snapshot.status);
    if (!key || key !== account.reloginAccountKey) return false;
  }
  if (account.reloginIdentity) {
    const identity = displayIdentity(snapshot.status);
    if (!identity || identity.toLowerCase() !== account.reloginIdentity.toLowerCase()) return false;
  }
  if (reloginExpectsEmail(account) && !snapshot.status.identity?.email?.trim()) return false;
  return true;
}

function identityUnconfirmed(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig): boolean {
  return !!account.reloginIdentity && !account.reloginAccountKey && !account.reloginRequireEmail
    && (!snapshot?.status || snapshot.failed
    || (snapshot.status.state === 'signed-in' && !displayIdentity(snapshot.status)?.trim()));
}

function assertBoundIdentity(
  snapshot: StatusSnapshot | undefined,
  account: PluginEngineAccountConfig,
  engineKey: string,
): void {
  if (hasConfirmedIdentityConflict(snapshot, account, engineKey))
    throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
  if (identityUnconfirmed(snapshot, account))
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Could not confirm the task subscription account. Please retry.');
  if (hasReloginRequirement(account) && !signedInFor(snapshot, account, engineKey))
    throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
  if (snapshot && !snapshot.failed && !signedInFor(snapshot, account, engineKey))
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
    assertBoundIdentity(state.status.get(key), account, ref.engineKey);
  });
}

function admissibleFor(
  snapshot: StatusSnapshot | undefined,
  account: PluginEngineAccountConfig,
  engineKey: string,
): boolean {
  if (needsVerification(snapshot)) return false;
  if (signedInFor(snapshot, account, engineKey)) return true;
  return account.id === 'default' && !hasReloginRequirement(account)
    && !account.pendingRemoteExposureConfirmation && !snapshot?.lastKnownIdentityConflict
    && !snapshot?.lastKnownSignedOut && !snapshot?.lastKnownNeedsVerification && (!snapshot || snapshot.failed);
}

function offersModel(snapshot: StatusSnapshot | undefined, model: string | undefined): boolean {
  const models = snapshot?.status?.models;
  return !model || model === PLUGIN_ENGINE_DEFAULT_MODEL || !models || models.includes(model);
}

export function readPluginEngineAccountBlocked(engineKey: string, accountId: string, model: string | undefined): boolean {
  const state = currentRuntime();
  const account = readPluginEnginePool(engineKey)?.accounts.find(entry => entry.id === accountId)
    ?? (accountId === 'default' ? DEFAULT_PLUGIN_ENGINE_ACCOUNT : undefined);
  return !account || accountBlocked(state, engineKey, account, model);
}

function modelQuotaView(state: AccountViewState, engineKey: string, accountId: string, model: string | undefined): AccountViewState {
  const key = accountKey(engineKey, accountId);
  const cached = state.usage.get(key);
  const usage = modelQuotaUsage(cached?.usage, model, engineKey);
  return !cached || !usage || usage === cached.usage ? state : { ...state, usage: new Map([[key, { ...cached, usage }]]) };
}

function accountBlocked(view: AccountViewState, engineKey: string, account: PluginEngineAccountConfig, model: string | undefined): boolean {
  const state = modelQuotaView(view, engineKey, account.id, model);
  if (accountCooling(state, engineKey, account.id, model)) return true;
  const key = accountKey(engineKey, account.id);
  const snapshot = state.status.get(key);
  if (hasConfirmedIdentityConflict(snapshot, account, engineKey)) return true;
  if (snapshot && !snapshot.failed
    && ((!signedInFor(snapshot, account, engineKey) && !identityUnconfirmed(snapshot, account))
      || needsVerification(snapshot) || !offersModel(snapshot, model))) return true;
  return pluginUsageState(state.usage.get(key)?.usage, model, Date.now()).limited;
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

export async function refreshPluginEngineAccountForSend(
  engineKey: string,
  accountId: string,
  includeUsage = true,
): Promise<void> {
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(engineKey));
  if (!ref || !isPoolMember(ref.engineKey, accountId)) return;
  const state = currentRuntime();
  syncEngineGeneration(state, ref.engineKey);
  recordStatusActivity(state, accountKey(ref.engineKey, accountId));
  const read = readStatusThenUsage(state, ref, accountId, false, false, false, includeUsage).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([read, new Promise<void>(resolve => { timer = setTimeout(resolve, SELECTION_READ_BUDGET_MS); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  assertOwner(state);
}

export interface PluginEngineAccountLease {
  accountId: string;
  accountDir: string | undefined;
  pinned: boolean;
  recheckIdentity(): Promise<void> | undefined;
  assertDispatchable(): void;
  observeFailure(error: unknown, model: string | undefined, phase: 'start' | 'run'): boolean;
  bind(keys: string[], via?: string): Promise<void>;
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
  routedAccountId?: string;
  exclude?: ReadonlySet<string>;
  reservePercent?: number;
  dryRun?: boolean;
  canWrite?: () => boolean;
}

interface SelectionMember extends SchedulableMember {
  id: string;
  snapshot?: StatusSnapshot;
  fingerprint?: string;
  eligibleBeforeModel: boolean;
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
  const startEngineGen = syncEngineGeneration(state, engineKey);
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
  if (options.stayOnProvider && routedAccountId) {
    const routedAccount = pool.accounts.find(entry => entry.id === routedAccountId);
    if (!routedAccount || accountSuffix(pool, routedAccount.id) !== ref.suffix) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    }
  }
  const bindingAccount = binding ? pool.accounts.find(entry => entry.id === binding!.accountId) : undefined;
  if (options.stayOnProvider && binding && !bindingAccount) {
    if (options.resuming !== false) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    }
    binding = undefined;
  }
  if (binding && (binding.via ?? pluginEngineProviderId(engineKey)) !== providerId
    && pluginEngineProviderId(engineKey, accountSuffix(pool, binding.accountId)) !== providerId) {
    if (options.resuming !== false) throw new Error('The task subscription account changed');
    binding = undefined;
  }
  if (options.stayOnProvider && binding && accountSuffix(pool, binding.accountId) !== ref.suffix) {
    if (options.resuming !== false) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    }
    binding = undefined;
  }
  if (ref.suffix !== null && !pool.providers?.[ref.suffix] && (!binding || options.stayOnProvider))
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
  const selectionSuffix = binding ? accountSuffix(pool, binding.accountId) : ref.suffix;
  const selectionProvider = pluginEngineProviderId(engineKey, selectionSuffix);
  const boundConfig = binding && pool.accounts.find(account => account.id === binding!.accountId);
  const reservePercent = options.reservePercent ?? 0;
  const canReserveRebind = options.resuming === false && !!binding && !routedAccountId && reservePercent > 0;
  const rebind = options.resuming === false && !!binding
    && (!boundConfig || boundConfig.paused || readPluginEngineAccountBlocked(engineKey, binding.accountId, model));
  const pinnedTarget = routedAccountId ?? (binding && !rebind ? binding.accountId : undefined);

  const reads = pinnedTarget && !canReserveRebind
    ? (pool.accounts.some(account => account.id === pinnedTarget) ? [pinnedTarget] : [])
    : providerAccounts(pool, selectionSuffix).filter(account => !account.paused).map(account => account.id);
  const canWrite = options.canWrite ?? ALWAYS_WRITABLE;
  const pending = new Set<Promise<unknown>>();
  for (const id of reads) {
    const read = readReserveUsage(state, ref, id, reservePercent, canWrite);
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
    if (options.stayOnProvider && (syncEngineGeneration(state, engineKey) !== startEngineGen
      || !pluginEngineHasAccountPool(engineKey)
      || (ref.suffix !== null && !latest.providers?.[ref.suffix])))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    const group = providerAccounts(latest, selectionSuffix);
    expirePendingStarts(state);
    const pendingKey = keys.map(key => `${engineKey}|${key}`).find(key => state.pendingStarts.has(key));
    const reserved = pendingKey ? state.pendingStarts.get(pendingKey) : undefined;
    const now = Date.now();
    const boundHold = canReserveRebind && !rebind && binding
      ? pluginReserveHold(state, engineKey, binding.accountId, model, reservePercent, now) : null;
    if (boundHold === 'quotaUnreadable' && pending.size) return null;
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
    const members = group.map((account): SelectionMember => {
      const key = accountKey(engineKey, account.id);
      const snapshot = state.status.get(key);
      const usage = pluginUsageState(state.usage.get(key)?.usage, model, now, engineKey);
      const loggingIn = [...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === account.id);
      const cooling = !effectivePinnedTarget && distinctActiveAccounts >= 2 ? accountCooling(state, engineKey, account.id, model) : undefined;
      const identityConflict = options.stayOnProvider === true && hasConfirmedIdentityConflict(snapshot, account, engineKey);
      const unverifiedStatus = options.stayOnProvider === true
        && hasVerifiableConfirmedIdentity(account)
        && (!snapshot || snapshot.failed);
      const admissible = admissibleFor(snapshot, account, engineKey) && !identityConflict && !unverifiedStatus;
      const hold = pluginReserveHold(state, engineKey, account.id, model, reservePercent, now);
      const reserveHold = hold === 'quotaUnreadable' && !admissible ? null : hold;
      const eligibleBeforeModel = !loggingIn && admissible && !usage.limited && !reserveHold && !cooling;
      const modelSupported = offersModel(snapshot, model);
      let rejection: PluginPoolRejection | null = null;
      let retryAt: number | null = null;
      if (!loggingIn && modelSupported && snapshot?.status && !snapshot.failed) {
        if (!admissible && !cooling && !usage.limited) {
          if (needsVerification(snapshot)) {
            if (signedInFor(snapshot, account, engineKey) && !identityConflict) rejection = 'verification';
          } else if (identityConflict || snapshot.status.state === 'signed-out' || displayIdentity(snapshot.status) || snapshot.status.fingerprint?.trim()) rejection = 'login';
        } else if (admissible && usage.limited && !cooling) {
          rejection = 'quota';
          retryAt = usage.resetAtMs;
        } else if (admissible && cooling && !usage.limited) {
          rejection = 'cooling';
          retryAt = cooling.until;
        }
      } else if (!loggingIn && (identityConflict || hasReloginRequirement(account))) {
        rejection = 'login';
      }
      return {
        id: account.id,
        key: account.id,
        snapshot,
        eligibleBeforeModel,
        modelSupported,
        rejection,
        retryAt,
        ...(snapshot?.status?.state === 'signed-in' && snapshot.status.fingerprint ? { fingerprint: snapshot.status.fingerprint } : {}),
        limited: usage.limited,
        reserveHold,
        usable: eligibleBeforeModel && modelSupported,
        paused: account.paused,
        running: state.running.get(key)?.size ?? 0,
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
    const picked = effectivePinnedTarget === undefined ? pickRouteMember(members, strategy, {
      exclude, lastPicked: state.lastPicked.get(selectionProvider),
      weightCounters: state.weightCounters.get(selectionProvider),
    }) : null;
    weightStep = picked?.weightStep;
    let choice = effectivePinnedTarget ?? picked?.key ?? null;
    if (!choice && pending.size) return null;
    let pinned = effectivePinnedTarget !== undefined;
    if (!choice && rebind && !reserveRebind && binding && boundConfig && !boundConfig.paused) {
      choice = binding.accountId;
      pinned = true;
    }
    const member = members.find(entry => entry.id === choice);
    if (reserved && member && member.running - (reserved.accountId === choice ? 1 : 0) >= member.limit)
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
    if (pinned) {
      const account = group.find(entry => entry.id === choice)
        ?? latest.accounts.find(entry => entry.id === choice);
      if (!account
        || (options.stayOnProvider && (account.paused || account.pendingRemoteExposureConfirmation || accountSuffix(latest, choice) !== ref.suffix || !offersModel(member.snapshot, model)))
        || (routedAccountId && (account.paused || !offersModel(member.snapshot, model)
          || readPluginEngineAccountBlocked(engineKey, choice, model))))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if ([...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === choice))
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      assertBoundIdentity(member.snapshot, account, engineKey);
      if (options.stayOnProvider && isKnownSignedOut(member.snapshot))
        throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      if (options.stayOnProvider && hasConfirmedIdentityConflict(member.snapshot, account, engineKey))
        throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      if (options.stayOnProvider && hasVerifiableConfirmedIdentity(account) && (!member.snapshot || member.snapshot.failed))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (options.stayOnProvider && (isKnownNeedsVerification(member.snapshot) || (member.snapshot && !member.snapshot.failed && needsVerification(member.snapshot))))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (member.reserveHold === 'quotaUnreadable' && pending.size) return null;
      if (member.reserveHold) throw poolReserveHoldError([member.reserveHold]);
      if (options.stayOnProvider && member.limited) {
        const usage = pluginUsageState(state.usage.get(accountKey(engineKey, choice))?.usage, model, now, engineKey);
        throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset'
          + (usage.resetAtMs && Number.isFinite(usage.resetAtMs) && usage.resetAtMs > now ? `\nresetAtMs=${usage.resetAtMs}` : ''));
      }
    } else if (!member.usable || member.paused) {
      throw new Error('No subscription account is available');
    }
    return { selected: choice, pinned, reserved, pendingKey };
  };
  let selection = select();
  while (!selection) {
    await Promise.race(pending);
    selection = select();
  }
  if (options.dryRun) return null;
  const { selected, pinned, reserved, pendingKey } = selection;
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
  const checkDispatchable = (sync: boolean) => {
    assertOwner(state);
    const generationCurrent = sync
      ? syncEngineGeneration(state, engineKey) === startEngineGen
      : matchesEngineGeneration(state, engineKey, startEngineGen);
    if (options.stayOnProvider && (!generationCurrent || !pluginEngineHasAccountPool(engineKey)))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    const latestPool = effectivePluginEnginePool(engineKey);
    const account = latestPool.accounts.find(entry => entry.id === selected);
    if (options.stayOnProvider && (!account || account.paused || account.pendingRemoteExposureConfirmation
      || (ref.suffix !== null && !latestPool.providers?.[ref.suffix])
      || accountSuffix(latestPool, selected) !== ref.suffix))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    if (!account) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected');
    if (account.paused) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
    if ([...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === selected))
      throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
    const snapshot = state.status.get(key);
    if (hasReloginRequirement(account)) assertBoundIdentity(snapshot, account, engineKey);
    if (options.stayOnProvider && isKnownSignedOut(snapshot))
      throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
    if (options.stayOnProvider && hasConfirmedIdentityConflict(snapshot, account, engineKey))
      throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
    if (options.stayOnProvider && hasVerifiableConfirmedIdentity(account) && (!snapshot || snapshot.failed))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    if (options.stayOnProvider && (isKnownNeedsVerification(snapshot)
      || (snapshot && !snapshot.failed && !offersModel(snapshot, model))))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
  };
  return {
    accountId: selected,
    accountDir,
    pinned,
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
    recheckIdentity: () => recheckBoundIdentity(state, ref, selected),
    assertDispatchable() {
      checkDispatchable(true);
    },
    observeFailure(error, failedModel, phase) {
      try {
        assertCurrent();
        if (options.stayOnProvider && (!matchesEngineGeneration(state, engineKey, startEngineGen)
          || !pluginEngineHasAccountPool(engineKey))) {
          return false;
        }
      } catch { return false; }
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
        if (state.usageFlights.has(key) || (state.directUsageFlights.get(key) ?? 0) > 0) {
          state.unscopedUsageDirty.add(key);
        }
        const prior = state.status.get(key);
        const poolAccount = effectivePluginEnginePool(engineKey).accounts.find(entry => entry.id === selected);
        const lastKnownSignedOut = prior?.status?.state === 'signed-out' || prior?.lastKnownSignedOut;
        const lastKnownNeedsVerification = needsVerification(prior) || prior?.lastKnownNeedsVerification;
        const lastKnownIdentityConflict = prior?.lastKnownIdentityConflict === true
          || (poolAccount ? hasConfirmedIdentityConflict(prior, poolAccount, engineKey) : false);
        const lastKnownUsageIdentity = prior?.lastKnownUsageIdentity ?? usageSnapshotIdentity(engineKey, prior?.status);
        const lastKnownIdentity = extractKnownIdentity(prior?.status) ?? prior?.lastKnownIdentity;
        const quotaLogin = prior?.quotaLogin;
        if (quotaLogin || lastKnownSignedOut || lastKnownNeedsVerification || lastKnownIdentityConflict || lastKnownUsageIdentity !== null || lastKnownIdentity) {
          state.status.set(key, {
            status: null,
            failed: true,
            at: 0,
            requestedAt: now,
            ...(quotaLogin ? { quotaLogin } : {}),
            ...(lastKnownSignedOut ? { lastKnownSignedOut: true } : {}),
            ...(lastKnownNeedsVerification ? { lastKnownNeedsVerification: true } : {}),
            ...(lastKnownIdentityConflict ? { lastKnownIdentityConflict: true } : {}),
            ...(lastKnownUsageIdentity !== null ? { lastKnownUsageIdentity } : {}),
            ...(lastKnownIdentity ? { lastKnownIdentity } : {}),
          });
        } else {
          state.status.delete(key);
        }
        state.modelCatalogs.delete(key);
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
    async bind(ids, via = providerId) {
      const assertBindCurrent = () => {
        if (options.stayOnProvider) {
          checkDispatchable(false);
          return;
        }
        assertCurrent();
      };
      assertBindCurrent();
      await writePluginEngineBindings(
        engineKey,
        ids,
        inferredDefault ? { inferredAccountId: selected } : selected,
        via,
        { assertCurrent: assertBindCurrent },
      );
      if (options.stayOnProvider) checkDispatchable(true);
      else assertCurrent();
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
      if (!handedOff && active.delete(token)) changed(engineKey, 'load');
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
      ?? (ref.suffix === null && nativeSessionId ? 'default' : undefined))
    : (ref.suffix === null ? 'default' : undefined);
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
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || ref.hostProviderId !== undefined || !pluginEngineHasAccountPool(ref.engineKey)) return false;
  const binding = readPluginEngineTaskAccount(ref.engineKey, sessionId, nativeSessionId)
    ?? (ref.suffix === null && nativeSessionId ? { accountId: 'default' } : undefined);
  if (!binding) return false;
  const pool = effectivePluginEnginePool(ref.engineKey);
  if (!bindingMatchesProvider(pool, ref, binding) && (binding.via ?? pluginEngineProviderId(ref.engineKey)) !== ref.providerId) {
    return false;
  }
  const published = providerAccounts(pool, ref.suffix);
  const inPublished = published.some(account => account.id === binding.accountId);
  const minimum = inPublished ? 2 : 1;
  if (published.length < minimum) return false;
  try {
    await acquirePluginEngineAccount(ref.providerId, model, [], {
      resuming: false,
      dryRun: true,
      stayOnProvider: true,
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
    canWrite?: () => boolean;
  } = {},
): Promise<PluginEngineSessionAccountView> {
  const canWrite = options.canWrite ?? ALWAYS_WRITABLE;
  const switchDeadline = performance.now() + SELECTION_READ_BUDGET_MS;
  const state = currentRuntime();
  assertOwner(state);
  if (options.remote && !options.ownComputer) return { providerId, state: 'unavailable' };
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return { providerId, state: options.remote ? 'unavailable' : 'legacy' };
  if (!pluginEngineHasAccountPool(ref.engineKey)) return { providerId, state: ref.suffix !== null ? 'unavailable' : 'legacy' };
  syncEngineGeneration(state, ref.engineKey);
  const remoteRouteAdmits = () => {
    if (!options.remote) return true;
    if (!options.ownComputer || !options.isRemoteOffered) return false;
    return options.isRemoteOffered(ref.providerId, keys.model);
  };
  if (!remoteRouteAdmits()) return { providerId, state: 'unavailable' };
  const resolveBinding = () =>
    readPluginEngineTaskAccount(ref.engineKey, keys.sessionId, keys.nativeSessionId)
      ?? (ref.suffix === null && keys.nativeSessionId ? { accountId: 'default' } : undefined);
  const binding = resolveBinding();
  if (!binding) return { providerId, state: 'unassigned' };

  const targetSuffixFor = (pool: PluginEnginePoolConfig, accountId: string) =>
    pool.accounts.some(account => account.id === accountId) ? accountSuffix(pool, accountId) : ref.suffix;

  const matchesRemoteProvider = (pool: PluginEnginePoolConfig, entry: { accountId: string; via?: string }) => {
    if (!options.remote) return true;
    if (!resolvePluginEngineProvider(providerId)) return false;
    return bindingMatchesProvider(pool, ref, entry);
  };

  const canReplace = async (accountId: string): Promise<boolean> => {
    const latestPool = effectivePluginEnginePool(ref.engineKey);
    const targetSuffix = targetSuffixFor(latestPool, accountId);
    if (options.remote && (targetSuffix !== ref.suffix || !matchesRemoteProvider(latestPool, binding))) return false;
    const targetAccounts = providerAccounts(latestPool, targetSuffix);
    const minimum = targetAccounts.some(account => account.id === accountId) ? 2 : 1;
    if (targetAccounts.length < minimum || !remoteRouteAdmits()) return false;
    const budget = switchDeadline - performance.now();
    if (budget <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const available = await Promise.race([
        acquirePluginEngineAccount(pluginEngineProviderId(ref.engineKey, targetSuffix), keys.model, [], {
          resuming: false, dryRun: true, canWrite, ...(options.remote ? { stayOnProvider: true } : {}), exclude: new Set([accountId]),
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
  if (!matchesRemoteProvider(initialPool, binding)) return { providerId, state: 'unavailable' };
  const initialAccount = initialPool.accounts.find(entry => entry.id === binding.accountId);
  if (!initialAccount) {
    const switchAvailable = await canReplace(binding.accountId);
    const afterPool = effectivePluginEnginePool(ref.engineKey);
    const afterBinding = resolveBinding();
    if (!remoteRouteAdmits() || afterBinding?.accountId !== binding.accountId || !matchesRemoteProvider(afterPool, afterBinding)) {
      return { providerId, state: 'unavailable' };
    }
    return { providerId, state: 'unavailable', switchAvailable };
  }

  const targetSuffix = targetSuffixFor(initialPool, initialAccount.id);
  const hasOtherCandidate = providerAccounts(initialPool, targetSuffix).some(entry => entry.id !== initialAccount.id);
  if (!initialAccount.paused && hasOtherCandidate) {
    const budget = switchDeadline - performance.now();
    if (budget > 0) {
      const read = readStatusThenUsage(state, ref, initialAccount.id, false, false, false, true, canWrite).catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([read, new Promise<void>(resolve => { timer = setTimeout(resolve, budget); })]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      assertOwner(state);
    }
  }
  const latestPool = effectivePluginEnginePool(ref.engineKey);
  const latestBinding = resolveBinding();
  if (!remoteRouteAdmits() || latestBinding?.accountId !== initialAccount.id || !matchesRemoteProvider(latestPool, latestBinding)) {
    return { providerId, state: 'unavailable' };
  }
  const latestAccount = latestPool.accounts.find(entry => entry.id === initialAccount.id);
  if (!latestAccount) {
    const switchAvailable = await canReplace(initialAccount.id);
    const afterPool = effectivePluginEnginePool(ref.engineKey);
    const afterBinding = resolveBinding();
    if (!remoteRouteAdmits() || afterBinding?.accountId !== initialAccount.id || !matchesRemoteProvider(afterPool, afterBinding)) {
      return { providerId, state: 'unavailable' };
    }
    return { providerId, state: 'unavailable', switchAvailable };
  }

  const blocked = !latestAccount.paused && readPluginEngineAccountBlocked(ref.engineKey, latestAccount.id, keys.model);
  const switchAvailable = (blocked || latestAccount.paused) ? await canReplace(latestAccount.id) : undefined;
  const finalPool = effectivePluginEnginePool(ref.engineKey);
  const finalAccount = finalPool.accounts.find(entry => entry.id === latestAccount.id);
  const finalBinding = resolveBinding();
  if (!remoteRouteAdmits() || !finalAccount || finalBinding?.accountId !== latestAccount.id || !matchesRemoteProvider(finalPool, finalBinding)) {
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

async function readDirectDefaultUsage(
  state: RuntimeState,
  engineKey: string,
  options?: { reportWorkerFailure?: boolean; staleWhileRevalidate?: boolean; force?: boolean },
): Promise<GhostHarnessUsage | null> {
  const defaultKey = accountKey(engineKey, 'default');
  const markIfUnscoped = () => {
    const snap = state.status.get(defaultKey);
    if (!snap || snap.failed || blocksUsage(snap) || !isStatusFresh(snap, Date.now())) {
      state.unscopedUsageDirty.add(defaultKey);
    }
  };
  markIfUnscoped();
  state.directUsageFlights.set(defaultKey, (state.directUsageFlights.get(defaultKey) ?? 0) + 1);
  try {
    const readOptions = {
      ...(options?.reportWorkerFailure ? { reportWorkerFailure: true } : {}),
      ...(options?.staleWhileRevalidate ? { staleWhileRevalidate: true } : {}),
      ...(options?.force ? { force: true } : {}),
    };
    return await (Object.keys(readOptions).length > 0
      ? readPluginHarnessUsage(engineKey, undefined, readOptions)
      : readPluginHarnessUsage(engineKey));
  } finally {
    const remaining = (state.directUsageFlights.get(defaultKey) ?? 1) - 1;
    if (remaining > 0) state.directUsageFlights.set(defaultKey, remaining);
    else state.directUsageFlights.delete(defaultKey);
    markIfUnscoped();
  }
}

export async function readPluginEngineTaskUsage(
  key: string,
  sessionId: string,
  options: {
    fallbackToOriginal?: boolean;
    requireProviderMatch?: boolean;
    reportWorkerFailure?: boolean;
    canWrite?: () => boolean;
    staleWhileRevalidate?: boolean;
    forceRefresh?: boolean;
  } = {},
): Promise<GhostHarnessUsage | null> {
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(key));
  if (!ref || ref.hostProviderId !== undefined || !pluginEngineHasAccountPool(ref.engineKey)) return null;
  if (options.requireProviderMatch && !resolvePluginEngineProvider(ref.providerId)) return null;
  const canWrite = options.canWrite ?? ALWAYS_WRITABLE;
  const binding = readPluginEngineTaskAccount(ref.engineKey, sessionId);
  const swr = (options.staleWhileRevalidate ?? options.fallbackToOriginal === true) && options.forceRefresh !== true;
  if (!binding) {
    if (!options.fallbackToOriginal || ref.suffix !== null) return null;
    if (options.requireProviderMatch) {
      if (!defaultCanProbeOnBase(ref.engineKey)) return null;
      const state = currentRuntime();
      const startEngineGen = syncEngineGeneration(state, ref.engineKey);
      const defaultKey = accountKey(ref.engineKey, 'default');
      let defaultSnap = state.status.get(defaultKey);
      if (!defaultSnap || !isStatusFresh(defaultSnap, Date.now())) {
        await readStatusWithBudget(state, ref, 'default', canWrite);
        assertOwner(state);
        defaultSnap = state.status.get(defaultKey);
      }
      if (!defaultSnap || defaultSnap.failed || defaultSnap.status?.state !== 'signed-in'
        || !isStatusFresh(defaultSnap, Date.now())
        || blocksUsage(defaultSnap) || isKnownSignedOut(defaultSnap) || isKnownNeedsVerification(defaultSnap)
        || syncEngineGeneration(state, ref.engineKey) !== startEngineGen
        || !pluginEngineHasAccountPool(ref.engineKey)
        || !resolvePluginEngineProvider(ref.providerId)
        || !isPluginEngineDefaultAccountOnBase(ref.engineKey)
        || readPluginEngineTaskAccount(ref.engineKey, sessionId)) {
        return null;
      }
      const startUsageId = usageSnapshotIdentity(ref.engineKey, defaultSnap.status);
      const startSeq = state.identityChangeSeq.get(defaultKey) ?? 0;
      if (startUsageId === null) return null;
      const usage = await readDirectDefaultUsage(state, ref.engineKey, {
        reportWorkerFailure: options.reportWorkerFailure,
        staleWhileRevalidate: swr,
        force: options.forceRefresh === true,
      });
      assertOwner(state);
      let afterSnap = state.status.get(defaultKey);
      if (usage !== null && (!afterSnap || afterSnap.failed || !isStatusFresh(afterSnap, Date.now()))) {
        await readStatusWithBudget(state, ref, 'default', canWrite);
        assertOwner(state);
        afterSnap = state.status.get(defaultKey);
      }
      if (!afterSnap || afterSnap.failed || afterSnap.status?.state !== 'signed-in'
        || !isStatusFresh(afterSnap, Date.now())
        || blocksUsage(afterSnap) || isKnownSignedOut(afterSnap) || isKnownNeedsVerification(afterSnap)
        || usageSnapshotIdentity(ref.engineKey, afterSnap.status) !== startUsageId
        || (state.identityChangeSeq.get(defaultKey) ?? 0) !== startSeq
        || syncEngineGeneration(state, ref.engineKey) !== startEngineGen
        || !pluginEngineHasAccountPool(ref.engineKey)
        || !resolvePluginEngineProvider(ref.providerId)
        || !isPluginEngineDefaultAccountOnBase(ref.engineKey)
        || readPluginEngineTaskAccount(ref.engineKey, sessionId)) {
        return null;
      }
      return usage;
    }
    return readDirectDefaultUsage(currentRuntime(), ref.engineKey, {
      reportWorkerFailure: options.reportWorkerFailure,
      staleWhileRevalidate: swr,
      force: options.forceRefresh === true,
    });
  }
  const boundAccount = effectivePluginEnginePool(ref.engineKey).accounts.find(account => account.id === binding.accountId);
  if (!boundAccount) return null;
  if (options.requireProviderMatch) {
    const state = currentRuntime();
    const startEngineGen = syncEngineGeneration(state, ref.engineKey);
    if (!bindingMatchesProviderStatically(effectivePluginEnginePool(ref.engineKey), ref, binding)) {
      return null;
    }
    const snapKey = accountKey(ref.engineKey, binding.accountId);
    let snap = state.status.get(snapKey);
    if (!snap || !isStatusFresh(snap, Date.now())) {
      await readStatusWithBudget(state, ref, binding.accountId, canWrite);
      assertOwner(state);
      if (!resolvePluginEngineProvider(ref.providerId)
        || syncEngineGeneration(state, ref.engineKey) !== startEngineGen
        || !pluginEngineHasAccountPool(ref.engineKey)) return null;
      const verified = readPluginEngineTaskAccount(ref.engineKey, sessionId);
      snap = state.status.get(snapKey);
      if (!verified || verified.accountId !== binding.accountId || !snap || snap.failed
        || snap.status?.state !== 'signed-in' || !isStatusFresh(snap, Date.now())
        || !activeBindingMatchesProvider(effectivePluginEnginePool(ref.engineKey), ref, verified)) {
        return null;
      }
    } else if (!activeBindingMatchesProvider(effectivePluginEnginePool(ref.engineKey), ref, binding)) {
      return null;
    }
    const startUsageId = usageSnapshotIdentity(ref.engineKey, snap.status);
    const startSeq = state.identityChangeSeq.get(snapKey) ?? 0;
    if (startUsageId === null) return null;
    if (swr) {
      const cached = state.usage.get(snapKey);
      if (cached && !cached.timedOut) {
        if (!isUsageFresh(cached, Date.now())) {
          void readUsage(state, ref, binding.accountId, false, false, canWrite).catch(() => undefined);
        }
        assertOwner(state);
        return cached.usage;
      }
    }
    const outcome = await readUsageOutcome(state, ref, binding.accountId, options.forceRefresh === true, false, canWrite);
    assertOwner(state);
    const usage = options.fallbackToOriginal !== true && outcome.failed && outcome.usage
      ? { ...outcome.usage, readFailed: true as const }
      : outcome.usage;
    let afterSnap = state.status.get(snapKey);
    if (usage !== null && (!afterSnap || afterSnap.failed || !isStatusFresh(afterSnap, Date.now()))) {
      await readStatusWithBudget(state, ref, binding.accountId, canWrite);
      assertOwner(state);
      afterSnap = state.status.get(snapKey);
    }
    if (!resolvePluginEngineProvider(ref.providerId)
      || syncEngineGeneration(state, ref.engineKey) !== startEngineGen
      || !pluginEngineHasAccountPool(ref.engineKey)) return null;
    const latestBinding = readPluginEngineTaskAccount(ref.engineKey, sessionId);
    if (!latestBinding || latestBinding.accountId !== binding.accountId
      || !afterSnap || afterSnap.failed || afterSnap.status?.state !== 'signed-in'
      || !isStatusFresh(afterSnap, Date.now())
      || usageSnapshotIdentity(ref.engineKey, afterSnap.status) !== startUsageId
      || (state.identityChangeSeq.get(snapKey) ?? 0) !== startSeq
      || !activeBindingMatchesProvider(effectivePluginEnginePool(ref.engineKey), ref, latestBinding)) {
      return null;
    }
    return usage;
  }
  const state = currentRuntime();
  syncEngineGeneration(state, ref.engineKey);
  const snapKey = accountKey(ref.engineKey, binding.accountId);
  const snap = state.status.get(snapKey);
  const checkColdIdentity = !snap && !boundAccount.pendingRemoteExposureConfirmation && canReadPersistedUsageSnapshots();
  if (!swr && (checkColdIdentity || (snap && !snap.failed && !isStatusFresh(snap, Date.now())))) {
    await readStatusWithBudget(state, ref, binding.accountId, canWrite);
    assertOwner(state);
    const afterSnap = state.status.get(snapKey);
    if (afterSnap && !afterSnap.failed
      && (blocksUsage(afterSnap) || !isStatusAdmissibleForUsage(ref.engineKey, binding.accountId, afterSnap))) {
      return null;
    }
  }
  const treatAsActive = !options.fallbackToOriginal
    && isAntigravityProviderId(pluginEngineProviderId(ref.engineKey))
    && hasDispatchedCurrentLogin(state, snapKey);
  if (swr) {
    if (snap && !snap.failed && (blocksUsage(snap) || !isStatusAdmissibleForUsage(ref.engineKey, binding.accountId, snap))) {
      return null;
    }
    const cached = state.usage.get(snapKey);
    if (cached && !cached.timedOut) {
      if (!isUsageFresh(cached, Date.now())) {
        void readUsage(state, ref, binding.accountId, false, false, canWrite, treatAsActive).catch(() => undefined);
      }
      assertOwner(state);
      return cached.usage;
    }
  }
  const outcome = await readUsageOutcome(state, ref, binding.accountId, options.forceRefresh === true, false, canWrite, treatAsActive);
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
  const engineGenAtStart = syncEngineGeneration(state, ref.engineKey);
  const epochAtStart = state.usageEpoch.get(key) ?? 0;
  const isCurrent = () => runtime === state
    && state.owner === activeOwnerScopeKey()
    && !isAppSessionBoundaryPending()
    && syncEngineGeneration(state, ref.engineKey) === engineGenAtStart
    && (state.usageEpoch.get(key) ?? 0) === epochAtStart;
  const status = state.status.get(key);
  if (blocksUsage(status)) return null;
  const statusIdentity = status && !status.failed ? usageSnapshotIdentity(ref.engineKey, status.status) : null;
  const cached = state.usage.get(key);
  if (cached && (status === undefined || (cached.identity ?? null) === statusIdentity)) return cached.usage;
  if (epochAtStart === 0 && canReadPersistedUsageSnapshots() && statusIdentity !== null && statusIdentity !== ANONYMOUS_USAGE_IDENTITY) {
    const persistKey = usagePersistKey(ref.engineKey, accountId, statusIdentity);
    const persisted = await readPersistedUsageSnapshot<GhostHarnessUsage>(persistKey, {
      validate: (value) => parseGhostHarnessUsage(value) ?? null,
    });
    if (!isCurrent()) return null;
    const latestStatus = state.status.get(key);
    if (blocksUsage(latestStatus)) return null;
    const latestIdentity = latestStatus && !latestStatus.failed ? usageSnapshotIdentity(ref.engineKey, latestStatus.status) : null;
    if (latestIdentity !== statusIdentity) return null;
    const latest = state.usage.get(key);
    if (latest && (latestStatus === undefined || (latest.identity ?? null) === latestIdentity)) return latest.usage;
    if (persisted) {
      state.usage.set(key, { usage: persisted.data, at: persisted.savedAt, timedOut: false, identity: latestIdentity });
      return persisted.data;
    }
  }
  const harnessCached = await readPluginHarnessUsage(ref.engineKey, dirOf(ref, accountId), { cacheOnly: true }).catch(() => null);
  if (!isCurrent()) return null;
  return blocksUsage(state.status.get(key)) ? null : harnessCached;
}

export async function readPluginEnginePoolAccountUsages(
  providerId: string,
  options?: { cacheOnly?: boolean },
): Promise<'unsupported' | PluginEnginePoolAccountUsage[] | undefined> {
  if (!parsePluginEngineProviderId(providerId)) return undefined;
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || ref.hostProviderId !== undefined) return [];
  const engine = liveEngine(ref.engineKey);
  if (!engine || engine.availability.state === 'unavailable') return [];
  if (!engine.reportsUsage) return 'unsupported';
  const cacheOnly = options?.cacheOnly === true;
  if (!engine.accounts?.methods.length) {
    if (ref.suffix !== null || !isPluginEngineDefaultAccountOnBase(ref.engineKey)) return [];
    const owner = activeOwnerScopeKey();
    const state = runtime?.owner === owner ? runtime : currentRuntime();
    const startEngineGen = syncEngineGeneration(state, ref.engineKey);
    const usage = await (cacheOnly
      ? readPluginHarnessUsage(ref.engineKey, undefined, { cacheOnly: true })
      : readDirectDefaultUsage(state, ref.engineKey)
    ).catch(() => null);
    if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) {
      throw new Error('Subscription account owner changed');
    }
    const latest = liveEngine(ref.engineKey);
    if (!latest || latest.availability.state === 'unavailable') return [];
    if (!latest.reportsUsage) return 'unsupported';
    if (!isPluginEngineDefaultAccountOnBase(ref.engineKey) || latest.accounts?.methods.length
      || syncEngineGeneration(state, ref.engineKey) !== startEngineGen) return [];
    return [{ usage }];
  }
  const state = currentRuntime();
  const startEngineGen = syncEngineGeneration(state, ref.engineKey);
  const pool = effectivePluginEnginePool(ref.engineKey);
  const accounts = providerAccounts(pool, ref.suffix).filter((account) => !account.paused && !account.pendingRemoteExposureConfirmation);
  if (accounts.length === 0) return [];
  const reads = await Promise.all(
    accounts.map(async (account) => {
      const key = accountKey(ref.engineKey, account.id);
      if (cacheOnly) {
        const status = state.status.get(key);
        const startSeq = state.identityChangeSeq.get(key) ?? 0;
        if (hasReloginRequirement(account)
          || hasConfirmedIdentityConflict(status, account, ref.engineKey)
          || hasActiveLogin(state, ref.engineKey, account.id)
          || (status !== undefined && (!admissibleFor(status, account, ref.engineKey) || blocksUsage(status)))) {
          return { account, status, startSeq, usage: null };
        }
        const usage = await readCachedUsage(state, ref, account.id).catch(() => null);
        return { account, status, startSeq, usage };
      }
      const status = await readStatus(state, ref, account.id, false, ALWAYS_WRITABLE, 'background').catch(() => undefined);
      const startSeq = state.identityChangeSeq.get(key) ?? 0;
      if (!status || status.failed || status.status?.state !== 'signed-in'
        || !isBackgroundStatusFresh(state, key, status, Date.now())
        || !admissibleFor(status, account, ref.engineKey)
        || hasConfirmedIdentityConflict(status, account, ref.engineKey)
        || hasActiveLogin(state, ref.engineKey, account.id)) {
        return { account, status, startSeq, usage: null };
      }
      const usage = await readUsage(state, ref, account.id).catch(() => null);
      return { account, status, startSeq, usage };
    }),
  );
  assertOwner(state);
  if (syncEngineGeneration(state, ref.engineKey) !== startEngineGen || !pluginEngineHasAccountPool(ref.engineKey)) return [];
  if (!cacheOnly) {
    const checkNow = Date.now();
    const staleReads = reads.filter((entry) => {
      if (entry.usage === null) return false;
      const key = accountKey(ref.engineKey, entry.account.id);
      const snap = state.status.get(key);
      return !snap || snap.failed || !isBackgroundStatusFresh(state, key, snap, checkNow);
    });
    if (staleReads.length > 0) {
      await Promise.all(staleReads.map((entry) => readStatusWithBudget(state, ref, entry.account.id, ALWAYS_WRITABLE, false, 'background')));
      assertOwner(state);
      if (syncEngineGeneration(state, ref.engineKey) !== startEngineGen || !pluginEngineHasAccountPool(ref.engineKey)) return [];
    }
  }
  const latestRef = resolvePluginEngineProvider(providerId);
  const latestEngine = latestRef && liveEngine(latestRef.engineKey);
  if (!latestRef || !latestEngine || latestEngine.availability.state === 'unavailable') return [];
  if (!latestEngine.reportsUsage) return 'unsupported';
  if (latestRef.suffix !== null && !latestEngine.accounts?.methods.length) return [];
  if (latestRef.suffix === null && !latestEngine.accounts?.methods.length
    && !isPluginEngineDefaultAccountOnBase(latestRef.engineKey)) return [];
  const latestServing = new Map(
    providerAccounts(effectivePluginEnginePool(latestRef.engineKey), latestRef.suffix)
      .filter((account) => {
        if (account.paused || account.pendingRemoteExposureConfirmation) return false;
        if (!latestEngine.accounts?.methods.length && account.id !== 'default') return false;
        const snap = state.status.get(accountKey(latestRef.engineKey, account.id));
        if (hasConfirmedIdentityConflict(snap, account, latestRef.engineKey)) return false;
        if (cacheOnly && snap === undefined) return !hasReloginRequirement(account);
        return !(hasVerifiableConfirmedIdentity(account) && (!snap || snap.failed));
      })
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
      const latestSnapshot = state.status.get(accountKey(latestRef.engineKey, entry.account.id));
      if (cacheOnly && entry.status === undefined && latestSnapshot === undefined) {
        return !hasReloginRequirement(latestAccount) && (latestAccount.id === 'default' || entry.usage !== null);
      }
      return admissibleFor(entry.status, latestAccount, latestRef.engineKey)
        && admissibleFor(latestSnapshot, latestAccount, latestRef.engineKey)
        && !hasConfirmedIdentityConflict(entry.status, latestAccount, latestRef.engineKey)
        && !hasConfirmedIdentityConflict(latestSnapshot, latestAccount, latestRef.engineKey)
        && !(hasVerifiableConfirmedIdentity(latestAccount)
          && (!entry.status || entry.status.failed || !latestSnapshot || latestSnapshot.failed));
    })
    .map((entry) => {
      const key = accountKey(latestRef.engineKey, entry.account.id);
      const snapshot = state.status.get(key);
      const loggingIn = [...state.logins.values()].some(login =>
        login.engineKey === latestRef.engineKey && login.accountId === entry.account.id);
      const entryUsageId = usageSnapshotIdentity(latestRef.engineKey, entry.status?.status);
      const latestUsageId = usageSnapshotIdentity(latestRef.engineKey, snapshot?.status);
      const sameSeq = (state.identityChangeSeq.get(key) ?? 0) === entry.startSeq;
      const statusConfirmed = Boolean(
        entry.status && !entry.status.failed && entry.status.status?.state === 'signed-in'
        && snapshot && !snapshot.failed && snapshot.status?.state === 'signed-in'
        && (cacheOnly || isBackgroundStatusFresh(state, key, snapshot, now))
        && sameSeq,
      );
      const cacheOnlyUsageAllowed = cacheOnly && entry.status === undefined && snapshot === undefined && sameSeq;
      return {
        usage: !loggingIn && (cacheOnlyUsageAllowed || (statusConfirmed && entryUsageId !== null && entryUsageId === latestUsageId))
          ? entry.usage
          : null,
        routing: {
          admissible: !loggingIn && admissibleFor(snapshot, latestServing.get(entry.account.id)!, latestRef.engineKey),
          supportedModels: snapshot?.status?.models,
          coolingScopes: distinct >= 2 ? currentCooling(state.cooling.get(key), now) : {},
        },
      };
    });
}

type AccountViewState = Pick<RuntimeState, 'status' | 'usage' | 'cooling' | 'running' | 'logins'>;

function accountStatus(
  state: AccountViewState,
  engineKey: string,
  account: PluginEngineAccountConfig,
): SubscriptionAccountView['status'] {
  const key = accountKey(engineKey, account.id);
  const snapshot = state.status.get(key);
  if (hasConfirmedIdentityConflict(snapshot, account, engineKey)) return 'signed-out';
  if (!snapshot || snapshot.failed || identityUnconfirmed(snapshot, account)) return 'unavailable';
  if (!signedInFor(snapshot, account, engineKey)) return 'signed-out';
  if (needsVerification(snapshot)) return 'unavailable';
  const cooling = currentCooling(state.cooling.get(key), Date.now())[''];
  return cooling || pluginUsageState(state.usage.get(key)?.usage, undefined, Date.now(), engineKey).limited ? 'limited' : 'ready';
}

function pluginAccountKey(
  ref: Pick<PluginEngineProviderRef, 'engineKey' | 'ghostId' | 'harnessId'>,
  fingerprint: string,
): string {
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
  const mismatch = (!unconfirmed && (!!account.reloginIdentity || !!account.reloginAccountKey || !!account.reloginRequireEmail)
    && snapshot?.status?.state === 'signed-in' && !signedInFor(snapshot, account, ref.engineKey))
    || hasConfirmedIdentityConflict(snapshot, account, ref.engineKey);
  const identity = mismatch || unconfirmed ? (account.reloginIdentity ?? account.lastConfirmedIdentity) : live ?? account.lastConfirmedIdentity;
  const remembered = snapshot?.failed && !account.reloginIdentity && !account.reloginAccountKey && !account.reloginRequireEmail
    ? snapshot.confirmedPlan : undefined;
  const plan = mismatch || unconfirmed ? undefined : snapshot?.status?.plan
    ?? (remembered && remembered.email.toLowerCase() === identity?.toLowerCase() ? remembered.plan : undefined);
  const viewAccountKey = !mismatch && signedInFor(snapshot, account, ref.engineKey) && snapshot?.status?.fingerprint
    ? pluginAccountKey(ref, snapshot.status.fingerprint)
    : undefined;
  const usage = mismatch || unconfirmed || (hasReloginRequirement(account) && !signedInFor(snapshot, account, ref.engineKey))
    ? undefined
    : state.usage.get(key)?.usage;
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
      : signedInFor(snapshot, account, ref.engineKey) && snapshot?.status?.verification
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
  canWrite: () => boolean = ALWAYS_WRITABLE,
): Promise<SubscriptionPoolView> {
  const ref = resolvePluginEngineProvider(providerId);
  const engine = ref && liveEngine(ref.engineKey);
  if (!ref || !engine?.accounts) throw new Error('Account not found');
  const state = currentRuntime();
  syncEngineGeneration(state, ref.engineKey);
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
    if (!engine.reportsUsage || !target) throw new Error('Account not found');
    const targetKey = accountKey(ref.engineKey, target.id);
    let targetSnapshot = state.status.get(targetKey);
    if (targetSnapshot && isStatusFresh(targetSnapshot, Date.now()) && blocksUsage(targetSnapshot)) {
      throw new Error('Account not found');
    }
    if (!targetSnapshot || targetSnapshot.failed || !isStatusFresh(targetSnapshot, Date.now())) {
      targetSnapshot = await readStatus(state, ref, target.id, true, canWrite);
      assertOwner(state);
    }
    if (blocksUsage(targetSnapshot)) throw new Error('Account not found');
    const latestTarget = engine.accounts.methods.length
      ? effectivePluginEnginePool(ref.engineKey).accounts.find(account => account.id === target.id)
      : target;
    if (latestTarget && (!targetSnapshot.failed || target.id === 'default')
      && !hasConfirmedIdentityConflict(targetSnapshot, latestTarget, ref.engineKey)
      && !(hasReloginRequirement(latestTarget) && !signedInFor(targetSnapshot, latestTarget, ref.engineKey))) {
      await readUsage(state, ref, target.id, 'usage-only', true, canWrite);
    }
  } else {
    const now = Date.now();
    await Promise.all(accounts.map(account => {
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
              : canReusePassiveStatus(cachedStatus, account, ref.engineKey, now)))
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
      if (staleWhileRevalidate) {
        const statusValid = Boolean(cachedStatus && !cachedStatus.failed);
        const statusReadyForUsage = Boolean(
          statusValid && !blocksUsage(cachedStatus) && isStatusAdmissibleForUsage(ref.engineKey, account.id, cachedStatus),
        );
        const statusFreshOrReused = skipStatus || statusFresh;
        if (statusValid && cachedUsage && !cachedUsage.timedOut) {
          if (!statusFreshOrReused) {
            void readStatusThenUsage(state, ref, account.id, false, false, displayRead, true, canWrite, cadence).catch(() => undefined);
          } else if (statusReadyForUsage && !isUsageFresh(cachedUsage, now)) {
            void readUsage(state, ref, account.id, false, displayRead, canWrite).catch(() => undefined);
          }
          return Promise.resolve();
        }
        if (statusValid && !statusReadyForUsage) {
          if (!statusFreshOrReused) {
            void readStatusThenUsage(state, ref, account.id, false, false, displayRead, true, canWrite, cadence).catch(() => undefined);
          }
          return Promise.resolve();
        }
        if (statusValid) {
          if (!statusFreshOrReused) {
            void readStatus(state, ref, account.id, false, canWrite, cadence).catch(() => undefined);
          }
          return readUsage(state, ref, account.id, false, displayRead, canWrite).catch(() => {});
        }
      }
      if (skipStatus) {
        if (cachedStatus && !cachedStatus.failed && !blocksUsage(cachedStatus)
          && isStatusAdmissibleForUsage(ref.engineKey, account.id, cachedStatus)) {
          return readUsage(state, ref, account.id, forceAll, displayRead, canWrite).catch(() => {});
        }
        return Promise.resolve();
      }
      return readStatusThenUsage(
        state, ref, account.id, retry ? 'retry' : forceAll, forceAll, displayRead, true, canWrite, cadence,
      ).catch(() => {});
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
      if (row.authIssue || blocksUsage(snapshot) || (account && identityUnconfirmed(snapshot, account))) continue;
      const activeFlight = state.usageFlights.get(key);
      const currentUsageId = snapshot && !snapshot.failed ? usageSnapshotIdentity(ref.engineKey, snapshot.status) : null;
      const preview = displayRead && (!refresh.refreshUsageAccountId || refresh.refreshUsageAccountId === row.id)
        && activeFlight && activeFlight.identityAtStart === currentUsageId
        ? activeFlight.preview : undefined;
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
    return !snapshot?.failed && signedInFor(snapshot, candidate, ref.engineKey) && !accountBlocked(state, ref.engineKey, candidate, keys.model)
      && (state.running.get(key)?.size ?? 0) < effectiveConcurrencyLimit(candidate);
  });
  if (!account) return { providerId, state: 'unavailable', switchAvailable: canReplace() };
  const blocked = !account.paused && accountBlocked(state, ref.engineKey, account, keys.model);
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
  state: RuntimeState,
  ref: PluginEngineProviderRef,
  edit: (pool: PluginEnginePoolConfig) => PluginEnginePoolConfig,
  extra?: { pendingRemoteRevocation?: () => string | null },
): Promise<void> {
  const assertWritable = () => assertOwner(state);
  assertWritable();
  await updatePluginEnginePool(ref.engineKey, (pool) => {
    assertWritable();
    return edit(pool);
  }, { assertWritable, ...extra });
  assertWritable();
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
    && !account.lastConfirmedAccountKey
    && !account.reloginIdentity
    && !account.reloginAccountKey
    && !account.reloginRequireEmail
    && !account.pendingRemoteExposureConfirmation;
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
  afterLogin?: (isCancelled: () => boolean, markCommitted: () => void) => Promise<void>,
  onLoginStart?: () => void,
  onFailure?: (isCurrentLogin: () => boolean, postLoginStatus?: StatusSnapshot) => Promise<void>,
): Promise<boolean> {
  const fullKey = `${ref.engineKey}|${loginKey}`;
  if (state.logins.has(fullKey) || hasActiveLogin(state, ref.engineKey, accountId))
    throw new Error('login_in_progress');
  const dir = dirOf(ref, accountId);
  const login: LoginState = { engineKey: ref.engineKey, accountId, dir, created };
  state.logins.set(fullKey, login);
  changed(ref.engineKey);
  let postLoginStatus: StatusSnapshot | undefined;
  try {
    if (dir) await ensurePluginEngineAccountDir(dir);
    if (await beforeLogin?.() === false) {
      if (login.cancelled) throw new Error('login_cancelled');
      return false;
    }
    assertOwner(state);
    if (login.cancelled) throw new Error('login_cancelled');
    login.started = true;
    onLoginStart?.();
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
    let confirmed: StatusSnapshot | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const next = await readStatus(state, ref, accountId, true);
      postLoginStatus = next;
      assertOwner(state);
      if (login.cancelled) throw new Error('login_cancelled');
      if (next.failed) continue;
      confirmed = next;
      break;
    }
    if (!confirmed) throw new AccountServiceUnreachableError('plugin-unavailable');
    if (confirmed.status?.state !== 'signed-in') throw new PluginAccountLoginError('confirmation');
    const isCancelled = () => login.cancelled === true || state.logins.get(fullKey) !== login;
    let committed = false;
    login.started = false;
    await afterLogin?.(isCancelled, () => { committed = true; });
    assertOwner(state);
    if (!committed && isCancelled()) throw new Error('login_cancelled');
    void refreshAccountUsage(state, ref, accountId);
    return true;
  } catch (error) {
    login.started = false;
    await onFailure?.(() => state.logins.get(fullKey) === login, postLoginStatus).catch(() => {});
    throw error;
  } finally {
    if (state.logins.get(fullKey) === login) state.logins.delete(fullKey);
    changed(ref.engineKey);
  }
}

async function refreshAccountUsage(state: RuntimeState, ref: PluginEngineProviderRef, accountId: string): Promise<void> {
  await state.usageFlights.get(accountKey(ref.engineKey, accountId))?.complete.catch(() => null);
  const snapshot = state.status.get(accountKey(ref.engineKey, accountId));
  if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()
    || !isPoolMember(ref.engineKey, accountId) || blocksUsage(snapshot)
    || !isStatusAdmissibleForUsage(ref.engineKey, accountId, snapshot)) return;
  await readUsage(state, ref, accountId, true).catch(() => null);
}

export interface RunPluginEngineAccountCommandOptions {
  onSeparateProviderRetired?(providerId: string, assertCurrent: () => void): Promise<void>;
  isTargetRemotelyAccessible?(providerId: string): boolean;
  withProviderAccessLock?<T>(providerId: string, work: () => Promise<T>): Promise<T>;
  canWrite?(): boolean;
  staleWhileRevalidate?: boolean;
}

function revocationErrorCode(error: unknown): 'owner_changed' | 'policy_lock_busy' | 'revoke_failed' {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('account changed') || message.includes('owner changed') || message.includes('Subscription accounts changed')) {
    return 'owner_changed';
  }
  if (message.includes('permissions are busy')) return 'policy_lock_busy';
  return 'revoke_failed';
}

function reservedProviderSuffixes(state: RuntimeState, engineKey: string, providers: Record<string, unknown>): Set<string> {
  const used = new Set(Object.keys(providers));
  const prefix = `${pluginEngineProviderId(engineKey)}~`;
  for (const pendingId of [...state.pendingRemoteRevocations, ...readPendingPluginEngineRemoteRevocations()]) {
    if (pendingId.startsWith(prefix)) used.add(pendingId.slice(prefix.length));
  }
  return used;
}

function runWithAccessLock<T>(
  options: RunPluginEngineAccountCommandOptions | undefined,
  providerId: string | null,
  work: () => Promise<T>,
): Promise<T> {
  return providerId && options?.withProviderAccessLock
    ? options.withProviderAccessLock(providerId, work)
    : work();
}

function assertRemoteExposureConfirmed(
  options: RunPluginEngineAccountCommandOptions | undefined,
  targetProviderId: string,
  allowRemoteExposure: boolean | undefined,
): void {
  if (options?.isTargetRemotelyAccessible?.(targetProviderId) === true && allowRemoteExposure !== true) {
    throw new Error('target_remote_access_confirmation_required');
  }
}

async function clearPersistedPendingRevocation(state: RuntimeState, providerId: string): Promise<void> {
  try {
    await clearPendingPluginEngineRemoteRevocation(providerId, { assertWritable: () => assertOwner(state) });
  } catch {
    assertOwner(state);
  }
}

async function drainPendingRemoteRevocations(
  state: RuntimeState,
  options?: RunPluginEngineAccountCommandOptions,
): Promise<void> {
  if (!options?.onSeparateProviderRetired) return;
  assertOwner(state);
  const pending = [...new Set([...readPendingPluginEngineRemoteRevocations(), ...state.pendingRemoteRevocations])];
  if (pending.length === 0) return;
  for (const providerId of pending) {
    assertOwner(state);
    if (resolvePluginEngineProvider(providerId)) {
      state.pendingRemoteRevocations.delete(providerId);
      await clearPersistedPendingRevocation(state, providerId);
      continue;
    }
    try {
      await options.onSeparateProviderRetired(providerId, () => assertOwner(state));
      assertOwner(state);
      state.pendingRemoteRevocations.delete(providerId);
      await clearPersistedPendingRevocation(state, providerId);
    } catch (error) {
      assertOwner(state);
      state.pendingRemoteRevocations.add(providerId);
      log.warn('failed to drain retired plugin engine provider remote access revocation', {
        operation: 'drain_retired_separate_provider',
        phase: 'revoke_remote_access',
        code: revocationErrorCode(error),
      });
    }
  }
}

function pruneEmptySeparateProvider(
  pool: PluginEnginePoolConfig,
  suffix: string | null,
): { pool: PluginEnginePoolConfig; retiredSuffix: string | null } {
  if (suffix === null || !pool.providers?.[suffix] || providerAccounts(pool, suffix).length > 0) {
    return { pool, retiredSuffix: null };
  }
  const providers = { ...pool.providers };
  delete providers[suffix];
  return { pool: { ...pool, providers }, retiredSuffix: suffix };
}

async function retireSeparateProvider(
  state: RuntimeState,
  engineKey: string,
  suffix: string | null,
  options?: RunPluginEngineAccountCommandOptions,
): Promise<void> {
  if (!suffix) return;
  assertOwner(state);
  if (!options?.onSeparateProviderRetired) return;
  const providerId = pluginEngineProviderId(engineKey, suffix);
  try {
    await options.onSeparateProviderRetired(providerId, () => assertOwner(state));
    assertOwner(state);
    state.pendingRemoteRevocations.delete(providerId);
    await clearPersistedPendingRevocation(state, providerId);
  } catch (error) {
    assertOwner(state);
    state.pendingRemoteRevocations.add(providerId);
    log.warn('failed to revoke retired plugin engine provider remote access', {
      operation: 'retire_separate_provider',
      phase: 'revoke_remote_access',
      code: revocationErrorCode(error),
    });
    throw new Error('remote_access_revoke_failed');
  }
}

export async function runPluginEngineAccountCommand(
  command: SubscriptionAccountCommand & { methodId?: string; secret?: string },
  options?: RunPluginEngineAccountCommandOptions,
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
  const trackRetired = (retiredSuffix: () => string | null) => (
    options?.onSeparateProviderRetired
      ? { pendingRemoteRevocation: () => { const suffix = retiredSuffix(); return suffix ? pluginEngineProviderId(ref.engineKey, suffix) : null; } }
      : undefined
  );
  if (command.action !== 'read' && command.action !== 'cancel') {
    await drainPendingRemoteRevocations(state, options);
    assertOwner(state);
  }
  const clearRemovedAccount = (accountId: string) => {
    clearPluginEngineAccountCapacity(ref.engineKey, accountId);
    const key = accountKey(ref.engineKey, accountId);
    state.modelCatalogs.delete(key);
    forgetPluginAccountModels(key);
    if (accountId === 'default') rememberPluginHarnessModels(ref.engineKey, []);
    const login = state.status.get(key)?.quotaLogin;
    if (login) login.recent = undefined;
    state.cooling.delete(key);
    state.coolingRecordedAt.delete(key);
    void clearPluginEngineAccountCooling(ref.engineKey, accountId);
    invalidateAccountHarnessUsage(ref, accountId);
    invalidatePoolAccountUsage(state, ref.engineKey, accountId);
  };
  switch (command.action) {
    case 'read':
      return readPluginEnginePoolView(
        command.providerId,
        command.taskId,
        {
          ...command,
          ...(options?.staleWhileRevalidate === true && command.forceRefresh !== true ? { staleWhileRevalidate: true } : {}),
        },
        options?.canWrite,
      );
    case 'add': {
      if (!multi) throw new Error('Account not found');
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (ref.suffix !== null && !pool.providers?.[ref.suffix]) throw new Error('Account not found');
      if (pool.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
      assertRemoteExposureConfirmed(options, ref.providerId, command.allowRemoteExposure);
      const method = methodFor(command.methodId);
      const accountId = newPluginEngineAccountId();
      const addedDir = dirOf(ref, accountId);
      const cleanupAddedDir = async () => {
        if (state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
          state.status.delete(accountKey(ref.engineKey, accountId));
          state.usage.delete(accountKey(ref.engineKey, accountId));
          if (addedDir) await fs.rm(addedDir, { recursive: true, force: true }).catch(() => {});
        }
      };
      let committed = false;
      try {
        await runLogin(state, ref, command.loginKey, accountId, true, method, command.secret, undefined, async (isCancelled, markCommitted) => {
          assertOwner(state);
          if (isCancelled()) throw new Error('login_cancelled');
          const identityPatch = confirmedIdentityPatch(ref.engineKey, state.status.get(accountKey(ref.engineKey, accountId))?.status);
          await runWithAccessLock(options, ref.providerId, async () => {
            assertOwner(state);
            if (isCancelled()) throw new Error('login_cancelled');
            await withPool(state, ref, current => {
              if (isCancelled()) throw new Error('login_cancelled');
              if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
              if (current.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
              assertRemoteExposureConfirmed(options, ref.providerId, command.allowRemoteExposure);
              return {
                ...current,
                accounts: [...current.accounts, { ...DEFAULT_PLUGIN_ENGINE_ACCOUNT, id: accountId, ...identityPatch }],
                ...(ref.suffix ? { placement: { ...current.placement, [accountId]: ref.suffix } } : {}),
              };
            });
            committed = true;
            markCommitted();
          });
        });
        assertOwner(state);
      } catch (error) {
        if (!committed) await cleanupAddedDir();
        if (!committed || !(error instanceof Error) || error.message !== 'login_cancelled') throw error;
        assertOwner(state);
      }
      void clearPluginEngineAccountCooling(ref.engineKey, accountId);
      const retryStatus = ref.suffix === null && pool.accounts.length === 1 && pool.accounts[0]?.id === 'default'
        ? 'default' : undefined;
      return readPluginEnginePoolView(command.providerId, undefined, { retryStatus }, options?.canWrite);
    }
    case 'create': {
      if (!multi || ref.suffix !== null) throw new Error('Account not found');
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (pool.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
      const method = methodFor(command.methodId);
      const accountId = newPluginEngineAccountId();
      const createdDir = dirOf(ref, accountId);
      const cleanupCreatedDir = async () => {
        if (state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
          state.status.delete(accountKey(ref.engineKey, accountId));
          state.usage.delete(accountKey(ref.engineKey, accountId));
          if (createdDir) await fs.rm(createdDir, { recursive: true, force: true }).catch(() => {});
        }
      };
      let createdSuffix = '';
      let committed = false;
      try {
        await runLogin(state, ref, command.loginKey, accountId, true, method, command.secret, undefined, async (isCancelled, markCommitted) => {
          assertOwner(state);
          if (isCancelled()) throw new Error('login_cancelled');
          const identityPatch = confirmedIdentityPatch(ref.engineKey, state.status.get(accountKey(ref.engineKey, accountId))?.status);
          await withPool(state, ref, current => {
            createdSuffix = '';
            if (isCancelled()) throw new Error('login_cancelled');
            if (current.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
            const providers = current.providers ?? {};
            createdSuffix = newPluginEngineProviderSuffix(reservedProviderSuffixes(state, ref.engineKey, providers));
            return {
              ...current,
              accounts: [...current.accounts, { ...DEFAULT_PLUGIN_ENGINE_ACCOUNT, id: accountId, ...identityPatch }],
              providers: { ...providers, [createdSuffix]: { strategy: DEFAULT_ROUTE_STRATEGY } },
              placement: { ...current.placement, [accountId]: createdSuffix },
            };
          });
          committed = true;
          markCommitted();
        });
        assertOwner(state);
      } catch (error) {
        if (!committed) await cleanupCreatedDir();
        if (!committed || !(error instanceof Error) || error.message !== 'login_cancelled') throw error;
        assertOwner(state);
      }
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
            : {
              ...entry,
              reloginIdentity: undefined,
              reloginAccountKey: undefined,
              reloginRequireEmail: undefined,
              lastConfirmedIdentity: signedInIdentity,
              lastConfirmedAccountKey: statusAccountKey(ref.engineKey, snapshot.status),
              lastConfirmedIdentityKind: 'email' as const,
            }),
        };
      });
      assertOwner(state);
      state.cooling.delete(key);
      state.coolingRecordedAt.delete(key);
      void clearPluginEngineAccountCooling(ref.engineKey, accountId);
      invalidateAccountHarnessUsage(ref, accountId);
      invalidatePoolAccountUsage(state, ref.engineKey, accountId);
      state.usage.set(key, { usage: null, at: Date.now() });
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
      const pendingExposure = account.pendingRemoteExposureConfirmation === true;
      const expectedKey = pendingExposure
        ? undefined
        : account.reloginAccountKey ?? account.lastConfirmedAccountKey
          ?? (shown?.state === 'signed-in' ? statusAccountKey(ref.engineKey, shown) : undefined);
      const original = pendingExposure
        ? undefined
        : account.reloginIdentity ?? account.lastConfirmedIdentity
          ?? (shown?.state === 'signed-in' ? displayIdentity(shown) : undefined);
      const shownHasEmail = shown?.state === 'signed-in' ? Boolean(shown.identity?.email?.trim()) : undefined;
      const expectedHasEmail = !pendingExposure && (
        account.reloginRequireEmail === true
        || account.lastConfirmedIdentityKind === 'email'
        || (account.lastConfirmedIdentityKind === undefined && (
          shownHasEmail !== undefined ? shownHasEmail : Boolean(original && LOOKS_LIKE_EMAIL.test(original))
        ))
      );
      const verifiableIdentity = Boolean(expectedKey || (original && expectedHasEmail));
      const guardExposure = !verifiableIdentity && command.allowRemoteExposure !== true;
      if (guardExposure) {
        assertRemoteExposureConfirmed(options, ref.providerId, command.allowRemoteExposure);
      }
      const pauseUnconfirmedSlot = (guard?: () => boolean) => withPool(state, ref, current => {
        if (guard && !guard()) return current;
        const latest = current.accounts.find(entry => entry.id === account.id);
        if (!latest || (latest.paused && latest.pendingRemoteExposureConfirmation === true)) return current;
        return {
          ...current,
          accounts: current.accounts.map(entry => entry.id !== latest.id ? entry : {
            ...entry,
            paused: true,
            lastConfirmedIdentity: undefined,
            lastConfirmedAccountKey: undefined,
            lastConfirmedIdentityKind: undefined,
            pendingRemoteExposureConfirmation: true as const,
            ...(latest.autoPausedForRemoteExposure || !latest.paused ? { autoPausedForRemoteExposure: true as const } : {}),
          }),
        };
      });
      let didPrePause = false;
      let previousIdentity: Pick<PluginEngineAccountConfig, 'lastConfirmedIdentity' | 'lastConfirmedAccountKey' | 'lastConfirmedIdentityKind'> = {};
      let enteredPluginLogin = false;
      let afterLoginReached = false;
      const started = await runLogin(
        state,
        ref,
        command.loginKey,
        account.id,
        false,
        method,
        command.secret,
        async () => {
          if (!verifiableIdentity) {
            assertOwner(state);
            if (original) {
              await withPool(state, ref, current => {
                if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
                requireAccount(current, ref, account.id);
                assertRemoteExposureConfirmed(options, ref.providerId, command.allowRemoteExposure);
                return {
                  ...current,
                  accounts: current.accounts.map(entry => entry.id === account.id ? { ...entry, reloginIdentity: original } : entry),
                };
              });
              const before = await readStatus(state, ref, account.id, true);
              assertOwner(state);
              if (before.status?.state === 'signed-in') {
                const currentIdentity = displayIdentity(before.status);
                if (currentIdentity && currentIdentity.toLowerCase() !== original.toLowerCase()) {
                  throw new Error('account_signed_in_elsewhere');
                }
              }
            }
            if (guardExposure) {
              let flippedToPaused = false;
              let capturedIdentity: typeof previousIdentity = {};
              await withPool(state, ref, current => {
                flippedToPaused = false;
                capturedIdentity = {};
                if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
                const latest = requireAccount(current, ref, account.id);
                if ((state.running.get(accountKey(ref.engineKey, account.id))?.size ?? 0) > 0) throw new Error('Account is in use');
                assertRemoteExposureConfirmed(options, ref.providerId, command.allowRemoteExposure);
                flippedToPaused = !latest.paused;
                capturedIdentity = {
                  ...(latest.lastConfirmedIdentity ? { lastConfirmedIdentity: latest.lastConfirmedIdentity } : {}),
                  ...(latest.lastConfirmedAccountKey ? { lastConfirmedAccountKey: latest.lastConfirmedAccountKey } : {}),
                  ...(latest.lastConfirmedIdentityKind ? { lastConfirmedIdentityKind: latest.lastConfirmedIdentityKind } : {}),
                };
                return {
                  ...current,
                  accounts: current.accounts.map(entry => entry.id !== latest.id ? entry : {
                    ...entry,
                    paused: true,
                    lastConfirmedIdentity: undefined,
                    lastConfirmedAccountKey: undefined,
                    lastConfirmedIdentityKind: undefined,
                    pendingRemoteExposureConfirmation: true as const,
                    ...(flippedToPaused || latest.autoPausedForRemoteExposure ? { autoPausedForRemoteExposure: true as const } : {}),
                  }),
                };
              });
              didPrePause = flippedToPaused;
              previousIdentity = capturedIdentity;
            } else if (!original) {
              const current = effectivePluginEnginePool(ref.engineKey);
              if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
              requireAccount(current, ref, account.id);
              assertRemoteExposureConfirmed(options, ref.providerId, command.allowRemoteExposure);
            }
            return;
          }
          await withPool(state, ref, current => {
            if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
            requireAccount(current, ref, account.id);
            return {
              ...current,
              accounts: current.accounts.map(entry => entry.id === account.id ? {
                ...entry,
                ...(original ? { reloginIdentity: original } : {}),
                ...(expectedKey ? { reloginAccountKey: expectedKey } : {}),
                ...(expectedHasEmail ? { reloginRequireEmail: true as const } : {}),
              } : entry),
            };
          });
          const before = await readStatus(state, ref, account.id, true);
          assertOwner(state);
          if (before.status?.state === 'signed-in') {
            const currentIdentity = displayIdentity(before.status);
            const currentKey = statusAccountKey(ref.engineKey, before.status);
            if ((original && currentIdentity && currentIdentity.toLowerCase() !== original.toLowerCase())
              || (expectedKey && currentKey !== expectedKey)
              || (expectedHasEmail && Boolean(currentIdentity) && !before.status.identity?.email?.trim())) {
              const email = before.status.identity?.email;
              if (account.id === 'default' && isAntigravityProviderId(command.providerId)
                && command.canConfirmSignIn !== false
                && isSwitchableAccountIdentity(original)
                && isSwitchableAccountIdentity(email) && email === currentIdentity) return false;
              throw new Error('account_signed_in_elsewhere');
            }
          }
        },
        async (isCancelled, markCommitted) => {
          afterLoginReached = true;
          assertOwner(state);
          const nextStatus = state.status.get(accountKey(ref.engineKey, account.id))?.status;
          const identity = displayIdentity(nextStatus);
          const nextKey = statusAccountKey(ref.engineKey, nextStatus);
          if (original && !identity?.trim()) throw new AccountServiceUnreachableError('plugin-unavailable');
          const keyMismatch = Boolean(expectedKey && nextKey !== expectedKey);
          const nameMismatch = Boolean(original && identity?.toLowerCase() !== original.toLowerCase());
          const emailMismatch = Boolean(expectedHasEmail && !nextStatus?.identity?.email?.trim());
          if (keyMismatch || nameMismatch || emailMismatch) throw new Error('account_mismatch');
          if (isCancelled()) {
            if (!verifiableIdentity) await pauseUnconfirmedSlot().catch(() => {});
            throw new Error('login_cancelled');
          }
          let blockedExposure = false;
          let cancelledInCommit = false;
          let committed = false;
          try {
            await runWithAccessLock(options, !verifiableIdentity ? ref.providerId : null, async () => {
              assertOwner(state);
              await withPool(state, ref, current => {
                blockedExposure = false;
                cancelledInCommit = false;
                if (isCancelled()) {
                  cancelledInCommit = true;
                  const latest = current.accounts.find(entry => entry.id === account.id);
                  if (!verifiableIdentity && latest && !(latest.paused && latest.pendingRemoteExposureConfirmation === true)) {
                    return {
                      ...current,
                      accounts: current.accounts.map(entry => entry.id !== latest.id ? entry : {
                        ...entry,
                        paused: true,
                        lastConfirmedIdentity: undefined,
                        lastConfirmedAccountKey: undefined,
                        lastConfirmedIdentityKind: undefined,
                        pendingRemoteExposureConfirmation: true as const,
                        ...(latest.autoPausedForRemoteExposure || !latest.paused ? { autoPausedForRemoteExposure: true as const } : {}),
                      }),
                    };
                  }
                  return current;
                }
                if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
                const latest = requireAccount(current, ref, account.id);
                if (guardExposure && options?.isTargetRemotelyAccessible?.(ref.providerId) === true) {
                  blockedExposure = true;
                  return {
                    ...current,
                    accounts: current.accounts.map(entry => entry.id !== latest.id ? entry : {
                      ...entry,
                      paused: true,
                      lastConfirmedIdentity: undefined,
                      lastConfirmedAccountKey: undefined,
                      lastConfirmedIdentityKind: undefined,
                      pendingRemoteExposureConfirmation: true as const,
                      ...(latest.autoPausedForRemoteExposure ? { autoPausedForRemoteExposure: true as const } : {}),
                    }),
                  };
                }
                const restorePaused = !verifiableIdentity && latest.autoPausedForRemoteExposure === true ? { paused: false } : {};
                const nextPatch = confirmedIdentityPatch(ref.engineKey, nextStatus);
                return {
                  ...current,
                  accounts: current.accounts.map(entry => entry.id !== latest.id ? entry : {
                    ...entry,
                    ...restorePaused,
                    reloginIdentity: undefined,
                    reloginAccountKey: undefined,
                    reloginRequireEmail: undefined,
                    pendingRemoteExposureConfirmation: undefined,
                    autoPausedForRemoteExposure: undefined,
                    ...(verifiableIdentity
                      ? {
                          ...(nextPatch.lastConfirmedIdentity ? { lastConfirmedIdentity: nextPatch.lastConfirmedIdentity } : {}),
                          ...(nextPatch.lastConfirmedAccountKey ? { lastConfirmedAccountKey: nextPatch.lastConfirmedAccountKey } : {}),
                          ...(nextPatch.lastConfirmedIdentityKind ? { lastConfirmedIdentityKind: nextPatch.lastConfirmedIdentityKind } : {}),
                        }
                      : {
                          lastConfirmedIdentity: nextPatch.lastConfirmedIdentity,
                          lastConfirmedAccountKey: nextPatch.lastConfirmedAccountKey,
                          lastConfirmedIdentityKind: nextPatch.lastConfirmedIdentityKind,
                        }),
                  }),
                };
              });
              if (!cancelledInCommit && !blockedExposure) {
                committed = true;
                markCommitted();
              }
            });
          } catch (error) {
            if (!committed && !verifiableIdentity) {
              await pauseUnconfirmedSlot().catch(() => {});
              if (isCancelled()) throw new Error('login_cancelled');
            }
            if (!committed || !(error instanceof Error) || error.message !== 'login_cancelled') throw error;
          }
          if (cancelledInCommit) throw new Error('login_cancelled');
          if (blockedExposure) throw new Error('target_remote_access_confirmation_required');
        },
        () => { enteredPluginLogin = true; },
        async (isCurrentLogin, postLoginStatus) => {
          if (afterLoginReached || !isCurrentLogin()
            || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
          const checkSignedOut = () => postLoginStatus
            ? Promise.resolve(!postLoginStatus.failed && postLoginStatus.status?.state === 'signed-out')
            : readStatus(state, ref, account.id, true)
                .then(probe => !probe.failed && probe.status?.state === 'signed-out')
                .catch(() => false);
          if (!didPrePause) {
            if (!verifiableIdentity && enteredPluginLogin) {
              const confirmedSignedOut = await checkSignedOut();
              if (!confirmedSignedOut && isCurrentLogin()
                && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
                await pauseUnconfirmedSlot(isCurrentLogin).catch(() => {});
              }
            }
            return;
          }
          const safeToRestore = !enteredPluginLogin || await checkSignedOut();
          if (!safeToRestore || !isCurrentLogin()
            || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
          await withPool(state, ref, current => {
            if (!isCurrentLogin()) return current;
            const existing = current.accounts.find(entry => entry.id === account.id);
            if (!existing || !existing.pendingRemoteExposureConfirmation || !existing.autoPausedForRemoteExposure) return current;
            return {
              ...current,
              accounts: current.accounts.map(entry => entry.id !== existing.id ? entry : {
                ...entry,
                paused: false,
                pendingRemoteExposureConfirmation: undefined,
                autoPausedForRemoteExposure: undefined,
                ...(!enteredPluginLogin ? previousIdentity : {}),
              }),
            };
          }).catch(() => {});
        },
      );
      if (!started) return readPluginEnginePoolView(command.providerId);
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
        assertOwner(state);
      }
      return readPluginEnginePoolView(command.providerId);
    }
    case 'remove': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      requireAccount(pool, ref, command.accountId);
      if ((state.running.get(accountKey(ref.engineKey, command.accountId))?.size ?? 0) > 0) throw new Error('Account is in use');
      let retiredSuffix: string | null = null;
      await withPool(state, ref, current => {
        retiredSuffix = null;
        requireAccount(current, ref, command.accountId);
        if ((state.running.get(accountKey(ref.engineKey, command.accountId))?.size ?? 0) > 0) throw new Error('Account is in use');
        const placement = { ...current.placement };
        delete placement[command.accountId];
        const pruned = pruneEmptySeparateProvider(
          { ...current, accounts: current.accounts.filter(entry => entry.id !== command.accountId), placement },
          ref.suffix,
        );
        retiredSuffix = pruned.retiredSuffix;
        return pruned.pool;
      }, trackRetired(() => retiredSuffix));
      assertOwner(state);
      clearRemovedAccount(command.accountId);
      await retireSeparateProvider(state, ref.engineKey, retiredSuffix, options);
      return readPluginEnginePoolView(retiredSuffix ? pluginEngineProviderId(ref.engineKey) : command.providerId);
    }
    case 'reorder': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      for (const id of command.accountIds) requireAccount(pool, ref, id);
      const order = command.accountIds;
      await withPool(state, ref, current => {
        if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
        if (new Set(order).size !== order.length) throw new Error('Account not found');
        for (const id of order) requireAccount(current, ref, id);
        const moving = new Set(order);
        const byId = new Map(current.accounts.map(entry => [entry.id, entry]));
        let next = 0;
        return { ...current, accounts: current.accounts.map(entry => (moving.has(entry.id) ? byId.get(order[next++]!) ?? entry : entry)) };
      });
      return readPluginEnginePoolView(command.providerId);
    }
    case 'configure': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      const targetAccount = command.accountId !== undefined ? requireAccount(pool, ref, command.accountId) : undefined;
      const unpausingAccount = command.paused === false && targetAccount !== undefined;
      if (unpausingAccount && hasActiveLogin(state, ref.engineKey, targetAccount.id)) {
        throw new Error('Account is in use');
      }
      const lockUnpause = unpausingAccount && targetAccount.pendingRemoteExposureConfirmation === true
        ? ref.providerId
        : null;
      await runWithAccessLock(options, lockUnpause, () => withPool(state, ref, current => {
        if (ref.suffix !== null && !current.providers?.[ref.suffix]) throw new Error('Account not found');
        const latest = command.accountId !== undefined ? requireAccount(current, ref, command.accountId) : undefined;
        if (command.paused === false && latest) {
          if (hasActiveLogin(state, ref.engineKey, latest.id)) throw new Error('Account is in use');
          if (latest.pendingRemoteExposureConfirmation === true) {
            if (!lockUnpause) throw new Error('Subscription accounts changed');
            assertRemoteExposureConfirmed(options, ref.providerId, false);
          }
        }
        return {
          ...current,
          ...(command.strategy && ref.suffix === null ? { strategy: command.strategy } : {}),
          ...(command.strategy && ref.suffix !== null
            ? { providers: { ...current.providers, [ref.suffix]: { strategy: command.strategy } } } : {}),
          accounts: current.accounts.map(entry => entry.id !== command.accountId ? entry : {
            ...entry,
            ...(command.paused !== undefined ? { paused: command.paused } : {}),
            ...(command.paused === false ? { pendingRemoteExposureConfirmation: undefined, autoPausedForRemoteExposure: undefined } : {}),
            ...(command.paused === true ? { autoPausedForRemoteExposure: undefined } : {}),
            ...(command.limit !== undefined ? concurrencyLimitPatch(command.limit) : {}),
            ...(command.weight !== undefined ? { weight: command.weight } : {}),
            ...(command.label !== undefined ? { label: command.label ?? undefined } : {}),
          }),
        };
      }));
      return readPluginEnginePoolView(command.providerId);
    }
    case 'place': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      requireAccount(pool, ref, command.accountId);
      const target = command.target === null ? null : parsePluginEngineProviderId(command.target);
      if (command.target !== null && (!target || target.hostProviderId !== undefined || target.engineKey !== ref.engineKey
        || (target.suffix !== null && !pool.providers?.[target.suffix]))) throw new Error('Account not found');
      const lockTarget = target !== null && target.suffix !== ref.suffix ? target.providerId : null;
      let createdSuffix: string | null = null;
      let retiredSuffix: string | null = null;
      await runWithAccessLock(options, lockTarget, () => withPool(state, ref, current => {
        createdSuffix = null;
        retiredSuffix = null;
        requireAccount(current, ref, command.accountId);
        if (hasActiveLogin(state, ref.engineKey, command.accountId)) throw new Error('Account is in use');
        if (target !== null && target.suffix !== null && !current.providers?.[target.suffix]) {
          throw new Error('Account not found');
        }
        if (lockTarget) {
          assertRemoteExposureConfirmed(options, lockTarget, command.allowRemoteExposure);
        }
        const placement = { ...current.placement };
        let providers = current.providers ?? {};
        if (target === null) {
          createdSuffix = newPluginEngineProviderSuffix(reservedProviderSuffixes(state, ref.engineKey, providers));
          providers = { ...providers, [createdSuffix]: { strategy: DEFAULT_ROUTE_STRATEGY } };
          placement[command.accountId] = createdSuffix;
        } else if (target.suffix === null) delete placement[command.accountId];
        else placement[command.accountId] = target.suffix;
        const pruned = pruneEmptySeparateProvider({ ...current, providers, placement }, ref.suffix);
        retiredSuffix = pruned.retiredSuffix;
        return pruned.pool;
      }, trackRetired(() => retiredSuffix)));
      await retireSeparateProvider(state, ref.engineKey, retiredSuffix, options);
      const nextProviderId = createdSuffix
        ? pluginEngineProviderId(ref.engineKey, createdSuffix)
        : retiredSuffix
          ? pluginEngineProviderId(ref.engineKey)
          : command.providerId;
      return readPluginEnginePoolView(nextProviderId)
        .catch(() => readPluginEnginePoolView(pluginEngineProviderId(ref.engineKey)));
    }
    case 'merge': {
      const target = parsePluginEngineProviderId(command.target);
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (ref.suffix === null || !target || target.hostProviderId !== undefined || target.engineKey !== ref.engineKey
        || target.providerId === ref.providerId || !pool.providers?.[ref.suffix]
        || (target.suffix !== null && !pool.providers?.[target.suffix])) throw new Error('Account not found');
      let retiredSuffix: string | null = null;
      await runWithAccessLock(options, target.providerId, () => withPool(state, ref, current => {
        retiredSuffix = null;
        if (!current.providers?.[ref.suffix!]) throw new Error('Account not found');
        if (providerAccounts(current, ref.suffix).some(entry => hasActiveLogin(state, ref.engineKey, entry.id))) {
          throw new Error('Account is in use');
        }
        if (target.suffix !== null && !current.providers?.[target.suffix]) throw new Error('Account not found');
        assertRemoteExposureConfirmed(options, target.providerId, command.allowRemoteExposure);
        const placement = { ...current.placement };
        for (const account of providerAccounts(current, ref.suffix)) {
          if (target.suffix === null) delete placement[account.id];
          else placement[account.id] = target.suffix;
        }
        const pruned = pruneEmptySeparateProvider({ ...current, placement }, ref.suffix);
        retiredSuffix = pruned.retiredSuffix;
        return pruned.pool;
      }, trackRetired(() => retiredSuffix)));
      await retireSeparateProvider(state, ref.engineKey, retiredSuffix, options);
      return readPluginEnginePoolView(command.target);
    }
    case 'remove-provider': {
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (ref.suffix === null || !pool.providers?.[ref.suffix]) throw new Error('Account not found');
      const initialIds = providerAccounts(pool, ref.suffix).map(account => account.id);
      if (initialIds.some(id => (state.running.get(accountKey(ref.engineKey, id))?.size ?? 0) > 0)) throw new Error('Account is in use');
      let ids = new Set<string>();
      let retiredSuffix: string | null = null;
      await withPool(state, ref, current => {
        retiredSuffix = null;
        if (!current.providers?.[ref.suffix!]) throw new Error('Account not found');
        ids = new Set(providerAccounts(current, ref.suffix).map(account => account.id));
        if ([...ids].some(id => (state.running.get(accountKey(ref.engineKey, id))?.size ?? 0) > 0)) throw new Error('Account is in use');
        const placement = Object.fromEntries(Object.entries(current.placement ?? {}).filter(([id]) => !ids.has(id)));
        const providers = { ...current.providers };
        delete providers[ref.suffix!];
        retiredSuffix = ref.suffix!;
        return { ...current, accounts: current.accounts.filter(account => !ids.has(account.id)), placement, providers };
      }, trackRetired(() => retiredSuffix));
      assertOwner(state);
      for (const id of ids) clearRemovedAccount(id);
      await retireSeparateProvider(state, ref.engineKey, retiredSuffix, options);
      return readPluginEnginePoolView(pluginEngineProviderId(ref.engineKey));
    }
    default:
      throw new Error('Account not found');
  }
}

export function resetPluginEngineAccountsRuntimeForTests(): void {
  runtime = null;
  stopObservingRegistry?.();
  stopObservingRegistry = null;
  observedRegistry = null;
}
