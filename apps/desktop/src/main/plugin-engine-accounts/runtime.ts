/**
 * Account pools of plugin engines (subscription-account-pools.md 插件引擎的账号): the same
 * behaviour as the built-in Claude Code / Codex pools, for engines whose plugin keeps each account
 * in its own directory. Selection uses the provider group scheduler, failures the provider group
 * failure policy and cooldowns its format, so assignment, limits, weights, pauses and switching
 * match the built-in providers. What the plugin knows (sign-in, identity, plan, usage, models)
 * comes from its worker; Cindy never reads the agent's credentials.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';

import { claudeModelFamily } from '@cindy/maker-shared/subscription-usage';
import type { GhostHarnessAccountStatus, GhostHarnessUsage } from '@cindy/plugin-protocol';

import { createIpcError } from '../../shared/ipc-errors.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  clearPluginEngineAccountCapacity,
  observePluginEngineCapacityQuota,
  readPluginEngineCapacityEstimates,
} from '../usage/subscriptionCapacityQuota.js';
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
import { readTurnUsageResetAt } from '../goal-host/usageLimit.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { AccountServiceUnreachableError } from '../subscription-accounts/accountServiceError.js';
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
import { quotaWindowsScheduleState } from '../provider-group/usage.js';
import {
  concurrencyLimitPatch,
  effectiveConcurrencyLimit,
} from '../../shared/providerGroup.js';
import { DEFAULT_ROUTE_STRATEGY, type RouteStrategy } from '../../shared/routeStrategy.js';
import {
  MAX_SUBSCRIPTION_ACCOUNTS,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  isPluginEngineProviderIdShape,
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
  effectivePluginEnginePool,
  hasPluginEngineAccountBinding,
  readPluginEngineBinding,
  readPluginEnginePool,
  updatePluginEnginePool,
  writePluginEngineBindings,
  type PluginEngineAccountConfig,
  type PluginEnginePoolConfig,
} from './store.js';

const log = desktopMakerLogger.child('plugin-engine-accounts');

/** Same wording as the built-in pool, so callers and the chat show the same message. */
export const PLUGIN_ENGINE_ACCOUNTS_FULL_ERROR =
  '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit';
const STATUS_FRESH_MS = 60_000;
const STATUS_FAILURE_FRESH_MS = 5_000;
const USAGE_FRESH_MS = 60_000;
/** New assignment waits this long for every candidate's sign-in read, like the built-in pool. */
const SELECTION_READ_BUDGET_MS = 2_000;

/** Minimum remaining quota across all live matching windows before clearing a stale model limit cooldown. */
const USAGE_RECOVERY_CLEAR_COOLING_MIN_PERCENT = 5;

/** A new object marks a newly confirmed login, even if a signed-out account signs back in. */
interface QuotaLogin {
  identity: string;
  recent?: { models: readonly string[]; at: number };
}

interface QuotaDispatch {
  login: QuotaLogin | undefined;
  model: string;
}

interface StatusSnapshot {
  status: GhostHarnessAccountStatus | null;
  /** The plugin could not answer (busy, timed out, not running): not proof of a sign-out. */
  failed: boolean;
  /** Display only. Never use a previous plan as evidence of a current login. */
  confirmedPlan?: { email: string; plan: string };
  quotaLogin?: QuotaLogin;
  at: number;
  /** When the plugin was asked: a status asked before a quota read ended cannot reflect that read. */
  requestedAt: number;
}

interface LoginState {
  engineKey: string;
  accountId: string;
  dir: string | undefined;
  /** A fresh account: removed again when the sign-in does not finish. */
  created: boolean;
  cancelled?: boolean;
  started?: boolean;
}

const QUOTA_FOCUS_MAX_AGE_MS = 7 * 86_400_000;

interface RuntimeState {
  owner: string;
  status: Map<string, StatusSnapshot>;
  statusFlights: Map<string, Promise<StatusSnapshot>>;
  usage: Map<string, { usage: GhostHarnessUsage | null; at: number }>;
  usageFlights: Map<string, Promise<GhostHarnessUsage | null>>;
  running: Map<string, Map<string, QuotaDispatch | undefined>>;
  pendingStarts: Map<string, { accountId: string; token: string; until: number }>;
  lastPicked: Map<string, string>;
  /** 「按权重」的计数，键与 lastPicked 相同。只在内存里，重启后重新开始。 */
  weightCounters: Map<string, Map<string, number>>;
  cooling: Map<string, Record<string, number>>;
  coolingLoadedAt: number;
  /** When each in-session cooling scope was recorded, so stale cached usage cannot clear a newer limit. */
  coolingRecordedAt: Map<string, Record<string, number>>;
  logins: Map<string, LoginState>;
}

let runtime: RuntimeState | null = null;
const listeners = new Set<(providerId: string, change?: 'usage' | 'load') => void>();
const quotaModelListeners = new Set<() => void>();

/** View-only evidence changes do not invalidate routing catalogs or notify renderer subscribers. */
export function onLocalPluginAccountQuotaModelsChanged(listener: () => void): () => void {
  quotaModelListeners.add(listener);
  return () => { quotaModelListeners.delete(listener); };
}

function quotaModelsChanged(): void {
  for (const listener of quotaModelListeners) {
    try { listener(); } catch { /* A view cannot interrupt a lease or usage receipt. */ }
  }
}


function currentRuntime(): RuntimeState {
  const owner = activeOwnerScopeKey();
  if (runtime?.owner !== owner) {
    runtime = {
      owner,
      status: new Map(),
      statusFlights: new Map(),
      usage: new Map(),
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
        /* Views cannot invalidate a completed account operation. */
      }
    }
  }
}

/* ── Engines and providers ─────────────────────────────────────────────── */

function liveEngine(engineKey: string): PluginHarness | undefined {
  return getPluginHarnessRegistry().list().find(harness => harness.key === engineKey);
}

/** The plugin keeps accounts apart and lets Cindy add them (at least one sign-in method). */
export function pluginEngineHasAccountPool(engineKey: string): boolean {
  return !!liveEngine(engineKey)?.accounts?.methods.length;
}

/** Cheap guard for send paths: no engine here keeps accounts, so no task needs a session read. */
export function anyPluginEngineAccountPool(): boolean {
  return getPluginHarnessRegistry().list().some(harness => !!harness.accounts?.methods.length);
}

/** Accounts of one provider of the engine: its own (`suffix` null) or a taken-out one. */
function providerAccounts(pool: PluginEnginePoolConfig, suffix: string | null): PluginEngineAccountConfig[] {
  return pool.accounts.filter(account => (pool.placement?.[account.id] ?? null) === suffix);
}

function providerStrategy(pool: PluginEnginePoolConfig, suffix: string | null): RouteStrategy {
  return suffix === null ? pool.strategy : pool.providers?.[suffix]?.strategy ?? DEFAULT_ROUTE_STRATEGY;
}

/** The provider an account belongs to now. */
function accountSuffix(pool: PluginEnginePoolConfig, accountId: string): string | null {
  return pool.placement?.[accountId] ?? null;
}

/**
 * Taken-out providers that still hold accounts, with the identity of their first account; each is
 * listed like a provider of its own (a merged one has no accounts left and is not listed).
 */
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

/** Whether a provider id names this computer's engine provider or one of its taken-out providers. */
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
  /** Structural availability (not paused, signed-in/admissible, model offered), excluding quota/cooling limits. */
  admissible?: boolean;
  running: number;
  supportedModelIds?: ReadonlySet<string>;
  coolingScopes?: Record<string, number>;
  usage?: GhostHarnessUsage | null;
}

/**
 * Synchronous, side-effect-free projection of a local plugin engine account pool's individual
 * accounts for Smart Routing flat source expansion (2026-12-02 user decision: multi-account
 * plugin engines like Antigravity flatten into Smart Routing the same way as Anthropic/OpenAI).
 */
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
    const admissible = !account.paused && !loggingIn && admissibleFor(snapshot, account)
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

function isUsageFresh(cached: { usage: GhostHarnessUsage | null; at: number } | undefined, now: number): boolean {
  return !!cached && now - cached.at < USAGE_FRESH_MS;
}

/**
 * Probes only unpaused, non-signing-in accounts of `providerId` whose status or usage cache is
 * missing or expired (reusing any in-flight per-account reads).
 */
export async function warmPluginEnginePoolAccounts(providerId: string): Promise<void> {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return;
  const state = currentRuntime();
  if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return;
  const pool = effectivePluginEnginePool(ref.engineKey);
  const now = Date.now();
  const reportsUsage = Boolean(liveEngine(ref.engineKey)?.reportsUsage);
  const reads = providerAccounts(pool, ref.suffix)
    .filter((account) => !account.paused
      && ![...state.logins.values()].some((login) => login.engineKey === ref.engineKey && login.accountId === account.id)
      && (!isStatusFresh(state.status.get(accountKey(ref.engineKey, account.id)), now)
        || (reportsUsage && !isUsageFresh(state.usage.get(accountKey(ref.engineKey, account.id)), now))))
    .map((account) => Promise.all([readStatus(state, ref, account.id), readUsage(state, ref, account.id)]).catch(() => undefined));
  if (reads.length === 0) return;
  await Promise.all(reads);
}

export interface LocalPluginEngineCandidateProbeOptions {
  /**
   * - `'cached'`: 0ms synchronous check of fresh cache without waking plugin workers; marks cold or
   *   expired unpaused candidates `pending: true`.
   * - `'budget'`: probes cold/expired unpaused candidates up to `SELECTION_READ_BUDGET_MS` (2s) and
   *   returns `pending: true` if still in flight.
   * - `'wait'`: waits past the 2s budget on still-in-flight candidate probes when the route has no
   *   already-ready higher-priority candidate.
   */
  mode?: 'cached' | 'budget' | 'wait';
}

export interface LocalPluginEngineCandidateProbeResult {
  available: boolean;
  pending: boolean;
  /** Joins the exact in-flight reads started during `'budget'` without launching new status/usage RPCs. */
  wait?: () => Promise<boolean>;
}

/**
 * Probes whether a local plugin engine candidate (either a specific flattened/pinned `accountId` or
 * the unflattened provider pool) can run `model`, aligning pinned-vs-pool cooling and cold/expired
 * sign-in checks with `acquirePluginEngineAccount` without waking paused sibling slots.
 */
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
      const usageLimited = model !== undefined && pluginUsageState(usageCached?.usage, model, now).limited;
      if (usageFresh && usageLimited) return 'blocked';
      if (statusFresh && (!admissibleFor(snapshot, account) || (model !== undefined && !offersModel(snapshot, model)))) {
        return 'blocked';
      }
      if (statusFresh && usageFresh) {
        return admissibleFor(snapshot, account) && (model === undefined || (offersModel(snapshot, model) && !usageLimited))
          ? 'usable'
          : 'blocked';
      }
      // Match `acquirePluginEngineAccount`: after the 2s selection read budget expires, any slot
      // already admissible under its cached snapshot (including a previously confirmed `signed-in`
      // account whose refresh is slow, or an original `default` login with no negative snapshot)
      // proceeds immediately while its refresh finishes in the background; only slots that still
      // lack an admissible/unblocked snapshot (cold added accounts or expired negative/limited
      // snapshots being re-verified) stay `'probe'`.
      if (afterBudget) {
        if (admissibleFor(snapshot, account) && (model === undefined || (offersModel(snapshot, model) && !usageLimited))) {
          return 'usable';
        }
        return 'probe';
      }
      return 'probe';
    };

    if (accountId !== undefined) {
      const account = raw.find((entry) => entry.id === accountId);
      if (!account) return { usable: false, probeIds: [] };
      // Pinned/routed `accountId` always enforces cooling in `acquirePluginEngineAccount` (`readPluginEngineAccountBlocked`).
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
    const read = Promise.all([
      statusFresh ? Promise.resolve() : readStatus(state, ref, id),
      usageFresh ? Promise.resolve() : readUsage(state, ref, id),
    ]);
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

/** Pins a session to a specific plugin engine account picked by Smart Routing. */
export async function bindSessionPluginEngineAccount(
  sessionId: string,
  providerId: string,
  accountId: string,
  options?: { replace?: boolean },
): Promise<boolean> {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return false;
  const pool = effectivePluginEnginePool(ref.engineKey);
  if (!providerAccounts(pool, ref.suffix).some((account) => account.id === accountId)) return false;
  const key = `task:${sessionId}`;
  const existing = readPluginEngineBinding(ref.engineKey, key);
  if (existing && !options?.replace) return existing.accountId === accountId;
  await writePluginEngineBindings(ref.engineKey, [key], accountId, providerId);
  return true;
}

/** Reads the plugin engine account slot currently bound to a session, if any. */
export function readSessionBoundPluginEngineAccount(sessionId: string, providerId: string): string | undefined {
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return undefined;
  return readPluginEngineBinding(ref.engineKey, `task:${sessionId}`)?.accountId;
}

function dirOf(ref: { ghostId: string; harnessId: string }, accountId: string): string | undefined {
  return accountId === 'default' ? undefined : pluginEngineAccountDir(ref.ghostId, ref.harnessId, accountId);
}

/* ── What the plugin reports ───────────────────────────────────────────── */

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

async function readStatus(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  force: boolean | 'retry' = false,
): Promise<StatusSnapshot> {
  const key = accountKey(ref.engineKey, accountId);
  const cached = state.status.get(key);
  const fresh = cached && Date.now() - cached.at < (cached.failed ? STATUS_FAILURE_FRESH_MS : STATUS_FRESH_MS);
  if (!force && fresh) return cached;
  const flight = state.statusFlights.get(key);
  if (flight && force !== true) return flight;
  const requestedAt = Date.now();
  const read: Promise<StatusSnapshot> = (async (): Promise<StatusSnapshot> => {
    try {
      const status = await readPluginHarnessAccountStatus(ref.engineKey, dirOf(ref, accountId));
      return { status, failed: status === null, at: Date.now(), requestedAt };
    } catch {
      return { status: null, failed: true, at: Date.now(), requestedAt };
    }
  })().then(snapshot => {
    if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return snapshot;
    // A newer forced probe (including confirmation after login) owns the cache.
    const current = state.statusFlights.get(key);
    if (current !== read) return current ?? state.status.get(key) ?? snapshot;
    const previous = state.status.get(key);
    const status = snapshot.status;
    if (snapshot.failed) {
      if (!hasActiveLogin(state, ref.engineKey, accountId)) snapshot.confirmedPlan = previous?.confirmedPlan;
    } else if (status?.state === 'signed-in' && !status.verification && status.plan && status.identity?.email?.trim()) {
      snapshot.confirmedPlan = { email: status.identity.email, plan: status.plan };
    }
    // Keep the last confirmed login through failed probes, but do not render its evidence
    // until it is confirmed again. Success after a real sign-out starts a new login.
    const priorLogin = previous?.quotaLogin;
    const reportedIdentity = quotaAccountIdentity(snapshot.status);
    snapshot.quotaLogin = snapshot.failed || (reportedIdentity && priorLogin?.identity === reportedIdentity)
      ? priorLogin : reportedIdentity ? { identity: reportedIdentity } : undefined;
    const identityChanged = priorLogin !== snapshot.quotaLogin;
    if (identityChanged && priorLogin) priorLogin.recent = undefined;
    state.status.set(key, snapshot);
    const poolAccount = effectivePluginEnginePool(ref.engineKey).accounts.find(entry => entry.id === accountId);
    const admissibilityChanged = poolAccount
      ? admissibleFor(previous, poolAccount) !== admissibleFor(snapshot, poolAccount)
      : (previous ? previous.status?.state !== snapshot.status?.state || previous.failed !== snapshot.failed : snapshot.status?.state === 'signed-in');
    if (
      admissibilityChanged
      || (previous !== undefined && (previous.status?.state !== snapshot.status?.state || previous.failed !== snapshot.failed))
      || needsVerification(previous) !== needsVerification(snapshot)
      || !sameReportedModels(previous?.status, snapshot.status)
    )
      changed(ref.engineKey);
    else if (previous && identityChanged) quotaModelsChanged();
    const hadUsage = !!state.usage.get(key)?.usage;
    if (blocksUsage(snapshot) && (hadUsage || (previous?.status?.state === 'signed-in' && !blocksUsage(previous)))) {
      invalidatePluginHarnessUsage(ref.engineKey, dirOf(ref, accountId));
      if (hadUsage) {
        state.usage.set(key, { usage: null, at: Date.now() });
        changed(ref.engineKey, 'usage');
      }
    }
    // Verified in the browser: the quota the plugin could not read before is readable now.
    if (needsVerification(previous) && !needsVerification(snapshot) && snapshot.status?.state === 'signed-in')
      void (async () => {
        // A quota read may still be finishing when status changes. Let it finish before invalidating
        // both caches, so its stale null cannot win and the registry's manual cooldown is cleared.
        await state.usageFlights.get(key)?.catch(() => {});
        const current = state.status.get(key);
        if (
          runtime !== state
          || state.owner !== activeOwnerScopeKey()
          || isAppSessionBoundaryPending()
          || current?.status?.state !== 'signed-in'
          || blocksUsage(current)
        ) return;
        invalidatePluginHarnessUsage(ref.engineKey, dirOf(ref, accountId));
        await readUsage(state, ref, accountId, true);
      })().catch(() => {});
    const identity = displayIdentity(snapshot.status);
    if (snapshot.status?.state === 'signed-in' && identity) void rememberIdentity(ref.engineKey, accountId, identity);
    return snapshot;
  });
  state.statusFlights.set(key, read);
  void read.finally(() => { if (state.statusFlights.get(key) === read) state.statusFlights.delete(key); }).catch(() => {});
  return read;
}

/** Bounded write: only when the confirmed identity actually changed. */
async function rememberIdentity(engineKey: string, accountId: string, identity: string): Promise<void> {
  // The original login of an engine that can add accounts keeps its identity before any account
  // setting was saved too: a later re-login of it is checked against it.
  const pool = readPluginEnginePool(engineKey)
    ?? (accountId === 'default' && liveEngine(engineKey)?.accounts?.methods.length ? effectivePluginEnginePool(engineKey) : null);
  const account = pool?.accounts.find(entry => entry.id === accountId);
  if (!account || account.lastConfirmedIdentity === identity) return;
  // A re-login still waiting for its own identity keeps the guard; a matching identity clears it.
  const relogin = account.reloginIdentity;
  try {
    await updatePluginEnginePool(engineKey, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => entry.id !== accountId ? entry : {
        ...entry,
        ...(relogin && relogin.toLowerCase() !== identity.toLowerCase() ? {} : { lastConfirmedIdentity: identity }),
        ...(relogin && relogin.toLowerCase() === identity.toLowerCase() ? { reloginIdentity: undefined } : {}),
      }),
    }));
  } catch (error) {
    log.warn('plugin engine accounts: saving identity failed', { error: error instanceof Error ? error.name : typeof error });
  }
}

async function readUsage(
  state: RuntimeState,
  ref: { engineKey: string; ghostId: string; harnessId: string },
  accountId: string,
  force = false,
): Promise<GhostHarnessUsage | null> {
  if (!liveEngine(ref.engineKey)?.reportsUsage) return null;
  const key = accountKey(ref.engineKey, accountId);
  const cached = state.usage.get(key);
  if (!force && cached && Date.now() - cached.at < USAGE_FRESH_MS) return cached.usage;
  const flight = state.usageFlights.get(key);
  if (flight) return flight;
  const read = (async () => {
    let usage: GhostHarnessUsage | null = null;
    let probeResult: GhostHarnessUsage | null | undefined;
    try {
      usage = await readPluginHarnessUsage(ref.engineKey, dirOf(ref, accountId), {
        force,
        onProbeResult: result => { probeResult = result; },
      });
    } catch {
      usage = cached?.usage ?? null;
    }
    const probedAt = Date.now();
    if (probeResult !== undefined && runtime === state && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
      await state.statusFlights.get(key)?.catch(() => {});
      const snapshot = state.status.get(key);
      if (
        runtime === state
        && state.owner === activeOwnerScopeKey()
        && !isAppSessionBoundaryPending()
        && snapshot
        && !snapshot.failed
        && snapshot.status?.state === 'signed-in'
        && snapshot.requestedAt <= probedAt
        && (probeResult === null) !== needsVerification(snapshot)
      ) {
        await readStatus(state, ref, accountId, true);
      }
    }
    if (runtime !== state || state.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return null;
    if (blocksUsage(state.status.get(key))) usage = null;
    const readAt = Date.now();
    const previousUsage = state.usage.get(key)?.usage ?? null;
    state.usage.set(key, { usage, at: readAt });
    if (usage) observePluginEngineCapacityQuota(ref.engineKey, accountId, usage, readAt);
    if (JSON.stringify(previousUsage) !== JSON.stringify(usage)) changed(ref.engineKey, 'usage');
    if (usage && probeResult) reconcileCoolingWithUsage(state, ref.engineKey, accountId, probeResult, readAt);
    return usage;
  })();
  state.usageFlights.set(key, read);
  void read.finally(() => { if (state.usageFlights.get(key) === read) state.usageFlights.delete(key); }).catch(() => {});
  return read;
}

/** Scheduling facts of an account's usage for one model (the windows that limit that model). */
export function pluginUsageState(usage: GhostHarnessUsage | null | undefined, model: string | undefined, now: number) {
  const windows = (usage?.windows ?? []).filter(window => !window.models || (!!model && window.models.includes(model)));
  const live = windows.filter(window => window.resetsAt === undefined || window.resetsAt > now);
  const full = live.filter(window => window.remainingPercent <= 0);
  const timed = live.filter(window => window.windowMinutes !== undefined).map(window => ({
    usedPercent: 100 - window.remainingPercent,
    resetAtMs: window.resetsAt ?? null,
    windowMs: window.windowMinutes! * 60_000,
  }));
  const schedule = timed.length ? quotaWindowsScheduleState(timed, now) : null;
  return {
    limited: full.length > 0,
    resetAtMs: full.length > 0 && full.every(window => window.resetsAt !== undefined)
      ? Math.max(...full.map(window => window.resetsAt!)) : null,
    urgency: schedule?.urgency ?? null,
    fiveHourTight: schedule?.fiveHourTight ?? false,
    fiveHourLeft: schedule?.fiveHourLeft ?? null,
    headroom: schedule?.headroom ?? null,
  };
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

/** Display-only model evidence for the exact local account whose quota was read. No I/O. */
export function readLocalPluginAccountQuotaModels(engineKey: string, accountId: string, nowMs: number): readonly string[] {
  return localQuotaModels(currentRuntime(), accountKey(engineKey, accountId), nowMs);
}

/** Empty means the engine did not identify a concrete quota model. */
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
    if (!dispatch) continue; // A reservation has not sent a prompt.
    if (!dispatch.login) return []; // A dispatched prompt without a confirmed login is ambiguous.
    if (dispatch.login !== login) continue;
    if (!dispatch.model) return []; // A still-unresolved automatic model.
    running.add(dispatch.model);
  }
  if (running.size) return [...running];
  return login.recent && nowMs - login.recent.at < QUOTA_FOCUS_MAX_AGE_MS ? login.recent.models : [];
}

/**
 * Clears obsolete model-level usage-limit cooldowns once a fresh quota snapshot shows clear
 * headroom across every live window governing that scope (e.g. provider reset quota early).
 * Account-wide (`''`) cooldowns are left untouched because they also cover auth/overload errors.
 */
function reconcileCoolingWithUsage(
  state: RuntimeState,
  engineKey: string,
  accountId: string,
  usage: GhostHarnessUsage,
  now: number,
): void {
  const key = accountKey(engineKey, accountId);
  const scopes = currentCooling(state.cooling.get(key), now);
  const entries = Object.entries(scopes);
  if (!entries.length) return;
  const liveWindows = (usage.windows ?? []).filter(window => window.resetsAt === undefined || window.resetsAt > now);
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
      matching = liveWindows.filter(window => !window.models || window.models.includes(modelId));
    } else if (scope.startsWith('claude:')) {
      const family = scope.slice('claude:'.length);
      matching = liveWindows.filter(window => !window.models || window.models.some(m => claudeModelFamily(m) === family));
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

/** Signed in, but the provider wants the account verified in a browser before it can be used. */
function needsVerification(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot?.status?.state === 'signed-in' && !!snapshot.status.verification;
}

function blocksUsage(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot?.status?.state === 'signed-out' || needsVerification(snapshot);
}

function signedInFor(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig): boolean {
  if (snapshot?.status?.state !== 'signed-in') return false;
  // A re-login that ended as someone else keeps the account out until its own identity returns.
  if (account.reloginIdentity) {
    const identity = displayIdentity(snapshot.status);
    return !!identity && identity.toLowerCase() === account.reloginIdentity.toLowerCase();
  }
  return true;
}

/**
 * Whether an account may take new tasks. The agent's original login started tasks before the plugin
 * reported accounts; when the plugin cannot say anything about it (no data, read failed) it keeps
 * doing so rather than stopping a setup that worked. Accounts Cindy added must be confirmed signed in.
 */
function admissibleFor(snapshot: StatusSnapshot | undefined, account: PluginEngineAccountConfig): boolean {
  if (needsVerification(snapshot)) return false;
  if (signedInFor(snapshot, account)) return true;
  return account.id === 'default' && !account.reloginIdentity && (!snapshot || snapshot.failed);
}

/** `default` asks for whatever model the engine starts with, not for a model named so. */
function offersModel(snapshot: StatusSnapshot | undefined, model: string | undefined): boolean {
  const models = snapshot?.status?.models;
  return !model || model === PLUGIN_ENGINE_DEFAULT_MODEL || !models || models.includes(model);
}

/**
 * Whether the account cannot take this model right now: remembered failure, used-up quota or
 * signed out. Unknown (never read, read failed) is not blocked, like the built-in pool.
 */
export function readPluginEngineAccountBlocked(engineKey: string, accountId: string, model: string | undefined): boolean {
  const state = currentRuntime();
  const account = readPluginEnginePool(engineKey)?.accounts.find(entry => entry.id === accountId)
    ?? (accountId === 'default' ? DEFAULT_PLUGIN_ENGINE_ACCOUNT : undefined);
  return !account || accountBlocked(state, engineKey, account, model);
}

function accountBlocked(state: AccountViewState, engineKey: string, account: PluginEngineAccountConfig, model: string | undefined): boolean {
  if (accountCooling(state, engineKey, account.id, model)) return true;
  const key = accountKey(engineKey, account.id);
  const snapshot = state.status.get(key);
  if (snapshot && !snapshot.failed
    && (!signedInFor(snapshot, account) || needsVerification(snapshot) || !offersModel(snapshot, model))) return true;
  return pluginUsageState(state.usage.get(key)?.usage, model, Date.now()).limited;
}

/**
 * Before a send that could move to another account: re-read the task's account when its last
 * answer is older than the cache period (an idle task's sign-in may have lapsed since). Within the
 * period nothing is asked; a slow plugin answer finishes in the background and this send goes on
 * with what is known, like the selection reads.
 */
export async function refreshPluginEngineAccountForSend(engineKey: string, accountId: string): Promise<void> {
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(engineKey));
  if (!ref) return;
  const state = currentRuntime();
  const read = Promise.all([readStatus(state, ref, accountId), readUsage(state, ref, accountId)]).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([read, new Promise<void>(resolve => { timer = setTimeout(resolve, SELECTION_READ_BUDGET_MS); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  assertOwner(state);
}

/* ── Selection ─────────────────────────────────────────────────────────── */

export interface PluginEngineAccountLease {
  accountId: string;
  /** Directory for the endpoint; undefined for the agent's original login. */
  accountDir: string | undefined;
  /** Chosen from an existing task binding rather than by the pool policy. */
  pinned: boolean;
  assertDispatchable(): void;
  observeFailure(error: unknown, model: string | undefined, phase: 'start' | 'run'): boolean;
  /**
   * Records the account for these keys, through the provider the task is routed to (by default the
   * provider this lease was taken from).
   */
  bind(keys: string[], via?: string): Promise<void>;
  reserveForTask(taskId: string): void;
  prepareQuotaDispatch(): void;
  running(active: boolean, model?: string): void;
  updateRunningModel(model: string): void;
  /** An empty list is a positive receipt whose quota model was not fully identified. */
  observeQuotaUse(models: readonly string[]): void;
  release(): void;
}

function expirePendingStarts(state: RuntimeState): void {
  const now = Date.now();
  for (const [key, pending] of state.pendingStarts) {
    if (pending.until > now) continue;
    // Pending keys are `<engine key>|task:<id>`; running keys `<engine key>|<account id>`.
    state.running.get(accountKey(key.slice(0, key.indexOf('|')), pending.accountId))?.delete(pending.token);
    state.pendingStarts.delete(key);
  }
}

interface AcquireOptions {
  /** Resuming a native session: only its own account. */
  resuming?: boolean;
  /** Keep a shared guest task within the share's published provider (never move into private split providers). */
  stayOnProvider?: boolean;
  /** The local account chosen by Smart Routing; no account-pool fallback is allowed. */
  routedAccountId?: string;
  /** Accounts already tried in this start (each at most once). */
  exclude?: ReadonlySet<string>;
  /** Check that the policy can select an account, reserving nothing. */
  dryRun?: boolean;
}

/**
 * Picks the account a task runs on: its bound account, or the provider's policy among usable
 * accounts (built-in pool semantics). Returns null when the engine has no account pool.
 */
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
  if (routedAccountId) {
    // A cold start can repair an absent or stale task binding. A native history cannot change accounts.
    const nativeKey = options.resuming && keys.find(key => key.startsWith('native:'));
    if (nativeKey && (readPluginEngineBinding(engineKey, nativeKey)?.accountId ?? 'default') !== routedAccountId)
      throw new Error('The task subscription account changed');
    binding = undefined;
  } else if (bindings.some(entry => entry?.accountId !== binding?.accountId)) {
    throw new Error('The task subscription account changed');
  }
  const pool = effectivePluginEnginePool(engineKey);
  // A task the user moved to another provider of this engine picks there (a resume stays put).
  if (binding && (binding.via ?? pluginEngineProviderId(engineKey)) !== providerId
    && pluginEngineProviderId(engineKey, accountSuffix(pool, binding.accountId)) !== providerId) {
    if (options.resuming !== false) throw new Error('The task subscription account changed');
    binding = undefined;
  }
  // A shared guest task stays on the share's published provider: a fresh start after its
  // bound account moved into a private taken-out provider re-selects within ref.suffix.
  if (options.stayOnProvider && options.resuming === false && binding
    && accountSuffix(pool, binding.accountId) !== ref.suffix) {
    binding = undefined;
  }
  // A taken-out provider merged away keeps no accounts: only bound tasks still reach it.
  if (ref.suffix !== null && !pool.providers?.[ref.suffix] && !binding)
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
  const selectionSuffix = binding ? accountSuffix(pool, binding.accountId) : ref.suffix;
  const selectionProvider = pluginEngineProviderId(engineKey, selectionSuffix);
  const boundConfig = binding && pool.accounts.find(account => account.id === binding!.accountId);
  const rebind = options.resuming === false && !!binding
    && (!boundConfig || boundConfig.paused || readPluginEngineAccountBlocked(engineKey, binding.accountId, model));
  const pinnedTarget = routedAccountId ?? (binding && !rebind ? binding.accountId : undefined);

  // Each candidate completes its own sign-in read; one slow plugin call does not stop the others.
  const reads = (pinnedTarget ? [pinnedTarget] : providerAccounts(pool, selectionSuffix)
    .filter(account => !account.paused).map(account => account.id));
  const pending = new Set<Promise<unknown>>();
  for (const id of reads) {
    const read = Promise.all([readStatus(state, ref, id), readUsage(state, ref, id)]);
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

  /** The weighted step of the latest pick; recorded only when that pick is actually used. */
  let weightStep: RouteWeightStep | undefined;
  const select = () => {
    assertOwner(state);
    const latest = effectivePluginEnginePool(engineKey);
    const group = providerAccounts(latest, selectionSuffix);
    expirePendingStarts(state);
    const pendingKey = keys.map(key => `${engineKey}|${key}`).find(key => state.pendingStarts.has(key));
    const reserved = pendingKey ? state.pendingStarts.get(pendingKey) : undefined;
    const now = Date.now();
    const exclude = rebind && binding
      ? new Set([...(options.exclude ?? []), binding.accountId]) : options.exclude;
    // Count distinct unpaused accounts so cooling only diverts when another active account exists.
    const distinctActiveAccounts = new Set(group.filter(account => !account.paused).map(account => {
      const snap = state.status.get(accountKey(engineKey, account.id));
      return snap?.status?.state === 'signed-in' && snap.status.fingerprint
        ? `fp:${snap.status.fingerprint}` : `id:${account.id}`;
    })).size;
    const members = group.map((account): SchedulableMember & { id: string; snapshot?: StatusSnapshot; fingerprint?: string; limited: boolean } => {
      const key = accountKey(engineKey, account.id);
      const snapshot = state.status.get(key);
      const usage = pluginUsageState(state.usage.get(key)?.usage, model, now);
      const loggingIn = [...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === account.id);
      const cooling = !pinnedTarget && distinctActiveAccounts >= 2 ? accountCooling(state, engineKey, account.id, model) : undefined;
      return {
        id: account.id,
        key: account.id,
        snapshot,
        ...(snapshot?.status?.state === 'signed-in' && snapshot.status.fingerprint ? { fingerprint: snapshot.status.fingerprint } : {}),
        limited: usage.limited,
        usable: !loggingIn && admissibleFor(snapshot, account) && offersModel(snapshot, model) && !usage.limited && !cooling,
        paused: account.paused,
        running: state.running.get(key)?.size ?? 0,
        limit: effectiveConcurrencyLimit(account),
        weight: account.weight,
        urgency: usage.urgency,
        fiveHourTight: usage.fiveHourTight,
        fiveHourLeft: usage.fiveHourLeft,
        headroom: usage.headroom,
      };
    });
    // The same account signed in twice (the plugin's fingerprint) counts once: the first of them that
    // can take this task stands for it and carries the others' load, so pausing one directory never
    // blocks another that is still on.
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
    const picked = pinnedTarget === undefined ? pickRouteMember(members, strategy, {
      exclude, lastPicked: state.lastPicked.get(selectionProvider),
      weightCounters: state.weightCounters.get(selectionProvider),
    }) : null;
    weightStep = picked?.weightStep;
    let choice = pinnedTarget ?? picked?.key ?? null;
    if (!choice && pending.size) return null;
    let pinned = pinnedTarget !== undefined;
    // Every other account is blocked, full or tried: a fresh session stays on its bound account.
    if (!choice && rebind && binding && boundConfig && !boundConfig.paused) {
      choice = binding.accountId;
      pinned = true;
    }
    const member = members.find(entry => entry.id === choice);
    if (reserved && member && member.running - (reserved.accountId === choice ? 1 : 0) >= member.limit)
      throw new Error(PLUGIN_ENGINE_ACCOUNTS_FULL_ERROR);
    if (!choice && routeMembersFull(members, { exclude })) throw new Error(PLUGIN_ENGINE_ACCOUNTS_FULL_ERROR);
    if (!choice || !member) {
      if (!pinned) throw new Error('No subscription account is available');
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    }
    if (pinned) {
      const account = group.find(entry => entry.id === choice)
        ?? latest.accounts.find(entry => entry.id === choice);
      if (!account
        || (options.stayOnProvider && (account.paused || accountSuffix(latest, choice) !== ref.suffix || !offersModel(member.snapshot, model)))
        || (routedAccountId && (account.paused || !offersModel(member.snapshot, model)
          || readPluginEngineAccountBlocked(engineKey, choice, model))))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if ([...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === choice))
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      if (member.snapshot && !member.snapshot.failed && !signedInFor(member.snapshot, account))
        throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      if (options.stayOnProvider && member.snapshot && !member.snapshot.failed && needsVerification(member.snapshot))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (options.stayOnProvider && member.limited) {
        const usage = pluginUsageState(state.usage.get(accountKey(engineKey, choice))?.usage, model, now);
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
  state.lastPicked.set(selectionProvider, selected);
  if (weightStep?.pickedKey === selected)
    state.weightCounters.set(selectionProvider, applyRouteWeightStep(state.weightCounters.get(selectionProvider), weightStep));
  changed(engineKey, 'load');
  let released = false;
  let handedOff = false;
  const assertCurrent = () => {
    assertOwner(state);
    if (!effectivePluginEnginePool(engineKey).accounts.some(account => account.id === selected))
      throw new Error('Subscription account was disconnected');
  };
  const accountDir = dirOf(ref, selected);
  let quotaLogin = state.status.get(key)?.quotaLogin;
  const setRunning = (value: boolean, currentModel?: string) => {
    if (released) return;
    const was = active.has(token);
    const before = active.get(token);
    if (!value) active.delete(token);
    else if (currentModel === undefined) {
      if (!was) active.set(token, undefined);
    } else {
      const model = concretePluginQuotaModel(currentModel);
      if (!before || before.model !== model) active.set(token, { login: quotaLogin, model });
    }
    if (was !== active.has(token)) changed(engineKey, 'load');
    else if (before !== active.get(token) && runtime === state && !isAppSessionBoundaryPending())
      quotaModelsChanged();
  };
  return {
    accountId: selected,
    accountDir,
    pinned,
    assertDispatchable() {
      assertOwner(state);
      const latestPool = effectivePluginEnginePool(engineKey);
      const account = latestPool.accounts.find(entry => entry.id === selected);
      if (options.stayOnProvider && (!account || account.paused || accountSuffix(latestPool, selected) !== ref.suffix))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (!account) throw new Error('Subscription account was disconnected');
      if (account.paused) throw new Error('The task subscription account is disabled; retry to switch accounts');
      if ([...state.logins.values()].some(login => login.engineKey === engineKey && login.accountId === selected))
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      const snapshot = state.status.get(key);
      if (account.reloginIdentity && !signedInFor(snapshot, account))
        throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      if (options.stayOnProvider && snapshot && !snapshot.failed
        && (!offersModel(snapshot, model) || needsVerification(snapshot)))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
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
      const scope = usageLimit ? coolingScope(failedModel) : '';
      const until = !usageLimit
        ? now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS
        : resetAt !== null && resetAt > now ? resetAt : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
      const scopes = currentCooling(state.cooling.get(key), now);
      const previous = scopes[scope] ?? 0;
      delete scopes[scope];
      scopes[scope] = Math.max(previous, until);
      const trimmed = Object.fromEntries(Object.entries(scopes).slice(-PROVIDER_GROUP_COOLING_SCOPE_CAP));
      state.cooling.set(key, trimmed);
      const prevRecorded = state.coolingRecordedAt.get(key) ?? {};
      const nextRecorded: Record<string, number> = {};
      for (const keptScope of Object.keys(trimmed)) {
        if (keptScope === scope) nextRecorded[keptScope] = now;
        else if (prevRecorded[keptScope] !== undefined) nextRecorded[keptScope] = prevRecorded[keptScope];
      }
      state.coolingRecordedAt.set(key, nextRecorded);
      persistCooling(state, engineKey, selected);
      // Verification can fail without signing out. Force a fresh probe without treating
      // the failure as a different login, just as with an unsuccessful status read.
      if (decision.cause === 'auth') {
        const quotaLogin = state.status.get(key)?.quotaLogin;
        if (quotaLogin) state.status.set(key, { status: null, failed: true, at: 0, requestedAt: now, quotaLogin });
        else state.status.delete(key);
      }
      changed(engineKey);
      return true;
    },
    async bind(ids, via = providerId) {
      assertCurrent();
      await writePluginEngineBindings(engineKey, ids, selected, via);
      assertCurrent();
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
      // Only an explicit new prompt on an idle handle may pick up the same account's new login.
      // Running/terminal events continue to use the login captured for their dispatch.
      const snapshot = state.status.get(key);
      if (snapshot && !snapshot.failed && snapshot.quotaLogin && snapshot.quotaLogin.identity === quotaLogin?.identity) {
        quotaLogin = snapshot.quotaLogin;
      }
    },
    running: setRunning,
    updateRunningModel(model) {
      // A capability update cannot turn a reservation or an idle/closed handle into a dispatch.
      if (active.get(token) !== undefined) setRunning(true, model);
    },
    observeQuotaUse(models) {
      if (released || !quotaLogin || runtime !== state || isAppSessionBoundaryPending()
        || quotaLogin !== state.status.get(key)?.quotaLogin) return;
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

/**
 * The failure the failure policy should read. Startup errors arrive wrapped (stopped / cleanup
 * pending); the ACP engine's account errors carry structured signals on the inner error.
 */
export function pluginEngineFailureCause(error: unknown): unknown {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const signals = (current as { signals?: unknown }).signals;
    if (signals && typeof signals === 'object') return { message: current.message, ...(signals as object) };
    if (current.name === 'AcpAuthRequiredError') return { message: current.message, reason: 'acp-auth-required' };
    const cause = (current as { cause?: unknown }).cause;
    if (!(cause instanceof Error)) break;
    current = cause;
  }
  return error;
}

/**
 * Whether a task whose bound account cannot take its model right now can move to another account
 * of its provider (before-send switch and immediate continuation after a usage limit).
 */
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
  // A dry run selects exactly like a new assignment (limits, pauses, cooldowns) and reserves nothing.
  try {
    await acquirePluginEngineAccount(pluginEngineProviderId(ref.engineKey, targetSuffix),
      model, [], { resuming: false, dryRun: true, exclude: new Set([binding.accountId]) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a shared guest plugin engine task whose bound account cannot resume can move to another
 * healthy account within the share's published provider (never into private taken-out providers).
 */
export async function canSwitchHostedPluginEngineAccount(
  providerId: string,
  sessionId: string,
  model: string | undefined,
  nativeSessionId?: string,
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
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read-only session account status for a plugin engine task (own-computer remote failover).
 * Shares a short budget across stale status/usage refreshes and dry-run replacement admission,
 * never exposes identities or paths, and fails closed when remote access is not explicitly granted.
 */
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

  // A bound task starts in its account's current provider, even when its route still names the
  // original provider. Probe that same group or the controller could retire a usable session for
  // an account the next start cannot select.
  const targetSuffixFor = (pool: PluginEnginePoolConfig, accountId: string) =>
    pool.accounts.some(account => account.id === accountId) ? accountSuffix(pool, accountId) : ref.suffix;

  const canReplace = async (accountId: string): Promise<boolean> => {
    const latestPool = effectivePluginEnginePool(ref.engineKey);
    const targetSuffix = targetSuffixFor(latestPool, accountId);
    // A taken-out provider is not offered to other computers. Even if it has another account,
    // the original remote route cannot authorize a handoff into that provider.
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

  // Match local pre-send refresh: when another candidate exists, refresh a stale bound account
  // within the shared probe budget so an idle sign-out or updated quota is seen before sending.
  const targetSuffix = targetSuffixFor(initialPool, initialAccount.id);
  const hasOtherCandidate = providerAccounts(initialPool, targetSuffix).some(entry => entry.id !== initialAccount.id);
  if (!initialAccount.paused && hasOtherCandidate) {
    const budget = switchDeadline - performance.now();
    if (budget > 0) {
      const read = Promise.all([
        readStatus(state, ref, initialAccount.id),
        readUsage(state, ref, initialAccount.id),
      ]).catch(() => {});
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

  const blocked = !latestAccount.paused && readPluginEngineAccountBlocked(ref.engineKey, latestAccount.id, keys.model);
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
  /** Bound account was paused or removed on the executing computer (explicit routing decision). */
  disabled: boolean;
  /** Bound account cannot take this model now (cooling, quota exhausted, signed out). */
  blocked: boolean;
  /** Executing computer confirmed another account can take this route and model right now. */
  available: boolean;
}

/**
 * Controller-side query for a same-account remote Agent plugin engine task. Returns null on SSH,
 * provider shares, older executing hosts (INVALID_PARAMS), or when no handoff state is reported.
 */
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

/** The task's bound account, for the task's own displays (composer, model picker). */
export function readPluginEngineTaskAccount(engineKey: string, sessionId: string | undefined, nativeSessionId?: string) {
  const keys = [sessionId ? `task:${sessionId}` : '', nativeSessionId ? `native:${nativeSessionId}` : ''].filter(Boolean);
  for (const key of keys) {
    const binding = readPluginEngineBinding(engineKey, key);
    if (binding) return binding;
  }
  return undefined;
}

/**
 * The usage of the account a local task runs on (composer usage chip). `key` may name a taken-out
 * provider (`<engine>~<suffix>`). A task not yet assigned shows nothing rather than another account.
 */
export async function readPluginEngineTaskUsage(
  key: string,
  sessionId: string,
  options: { fallbackToOriginal?: boolean } = {},
): Promise<GhostHarnessUsage | null> {
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(key));
  if (!ref || !pluginEngineHasAccountPool(ref.engineKey)) return null;
  const binding = readPluginEngineTaskAccount(ref.engineKey, sessionId);
  // Another computer's id for a task whose Agent runs here is not known here: keep its old read.
  if (!binding) return options.fallbackToOriginal ? readPluginHarnessUsage(ref.engineKey) : null;
  const state = currentRuntime();
  const usage = await readUsage(state, ref, binding.accountId);
  assertOwner(state);
  return usage;
}

/**
 * Assignable signed-in account usage snapshots for a plugin engine provider (the engine itself or a
 * taken-out account provider), for owner-enabled quota sharing. Returns `undefined` when
 * `providerId` is not a plugin engine, `'unsupported'` when the live engine does not declare
 * `reportsUsage`, and an empty list when unavailable or no serving account is admissible.
 * Never returns account identities or credential paths.
 */
export async function readPluginEnginePoolAccountUsages(
  providerId: string,
): Promise<'unsupported' | Array<{ usage: GhostHarnessUsage | null }> | undefined> {
  if (!parsePluginEngineProviderId(providerId)) return undefined;
  const ref = resolvePluginEngineProvider(providerId);
  if (!ref) return [];
  const engine = liveEngine(ref.engineKey);
  if (!engine || engine.availability.state === 'unavailable') return [];
  if (!engine.reportsUsage) return 'unsupported';
  if (!engine.accounts?.methods.length) {
    const owner = activeOwnerScopeKey();
    const usage = await readPluginHarnessUsage(ref.engineKey).catch(() => null);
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
      const [status, usage] = await Promise.all([
        readStatus(state, ref, account.id).catch(() => undefined),
        readUsage(state, ref, account.id).catch(() => null),
      ]);
      return { account, status, usage };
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
  return reads
    .filter((entry) => {
      const latestAccount = latestServing.get(entry.account.id);
      return latestAccount !== undefined && admissibleFor(entry.status, latestAccount);
    })
    .map((entry) => ({ usage: entry.usage }));
}

/* ── Views ─────────────────────────────────────────────────────────────── */

type AccountViewState = Pick<RuntimeState, 'status' | 'usage' | 'cooling' | 'running' | 'logins'>;

function accountStatus(
  state: AccountViewState,
  engineKey: string,
  account: PluginEngineAccountConfig,
): SubscriptionAccountView['status'] {
  const key = accountKey(engineKey, account.id);
  const snapshot = state.status.get(key);
  if (!snapshot || snapshot.failed) return 'unavailable';
  if (!signedInFor(snapshot, account)) return 'signed-out';
  // Older views without the verification issue show it as unavailable (retry), not as signed out.
  if (needsVerification(snapshot)) return 'unavailable';
  const cooling = currentCooling(state.cooling.get(key), Date.now())[''];
  return cooling || pluginUsageState(state.usage.get(key)?.usage, undefined, Date.now()).limited ? 'limited' : 'ready';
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
  // Signed in as someone else: the row keeps naming the account it stands for, beside the current one.
  const mismatch = !!account.reloginIdentity && snapshot?.status?.state === 'signed-in' && !signedInFor(snapshot, account);
  const identity = mismatch ? account.reloginIdentity : live ?? account.lastConfirmedIdentity;
  const remembered = snapshot?.failed && !account.reloginIdentity ? snapshot.confirmedPlan : undefined;
  const plan = mismatch ? undefined : snapshot?.status?.plan
    ?? (remembered && remembered.email.toLowerCase() === identity?.toLowerCase() ? remembered.plan : undefined);
  const viewAccountKey = !mismatch && signedInFor(snapshot, account) && snapshot?.status?.fingerprint
    ? pluginAccountKey(ref, snapshot.status.fingerprint)
    : undefined;
  const usage = state.usage.get(key)?.usage;
  const activeCooling = currentCooling(state.cooling.get(key), Date.now());
  const coolingScopes = Object.keys(activeCooling).length > 0 ? activeCooling : undefined;
  let directory = '';
  try { directory = dirOf(ref, account.id) ?? ''; } catch { /* another owner's id: shown without a folder */ }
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

/** The pool of one provider of a plugin engine, in the built-in pool's view shape. */
export async function readPluginEnginePoolView(
  providerId: string,
  taskId?: string,
  refresh: boolean | { retryStatus?: true | string } = false,
): Promise<SubscriptionPoolView> {
  const ref = resolvePluginEngineProvider(providerId);
  const engine = ref && liveEngine(ref.engineKey);
  if (!ref || !engine?.accounts) throw new Error('Account not found');
  const state = currentRuntime();
  const pool = effectivePluginEnginePool(ref.engineKey);
  // Identity-only engines (no methods) report just the original login.
  const accounts = engine.accounts.methods.length ? providerAccounts(pool, ref.suffix) : [DEFAULT_PLUGIN_ENGINE_ACCOUNT];
  await Promise.all(accounts.map(account => {
    const retry = typeof refresh === 'object' && (refresh.retryStatus === true || refresh.retryStatus === account.id);
    return Promise.all([
      readStatus(state, ref, account.id, retry ? 'retry' : refresh === true),
      readUsage(state, ref, account.id, refresh === true),
    ]).catch(() => {});
  }));
  assertOwner(state);
  return projectPluginEnginePool(state, ref, engine.accounts, pool, accounts, taskId);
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

/** Snapshot only. Cold reads do not reconcile installations, load cooldown files or call a worker. */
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
    return !snapshot?.failed && signedInFor(snapshot, candidate) && !accountBlocked(state, ref.engineKey, candidate, keys.model)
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

/* ── Commands (settings, Helper) ───────────────────────────────────────── */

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
  methodId: string,
  secret: string | undefined,
  beforeLogin?: () => Promise<void>,
): Promise<void> {
  const fullKey = `${ref.engineKey}|${loginKey}`;
  if (state.logins.has(fullKey) || hasActiveLogin(state, ref.engineKey, accountId))
    throw new Error('login_in_progress');
  const dir = dirOf(ref, accountId);
  const login: LoginState = { engineKey: ref.engineKey, accountId, dir, created };
  state.logins.set(fullKey, login);
  changed(ref.engineKey);
  try {
    if (dir) await ensurePluginEngineAccountDir(dir);
    await beforeLogin?.();
    assertOwner(state);
    if (login.cancelled) throw new Error('login_cancelled');
    login.started = true;
    const result = await loginPluginHarnessAccount(ref.engineKey, dir, methodId, secret);
    assertOwner(state);
    if (login.cancelled) throw new Error('login_cancelled');
    if (!result.ok) {
      // Plugin messages may contain credentials, paths or identity. Only emit host-owned reasons.
      switch (result.error) {
        case 'cancelled': throw new Error('login_cancelled');
        case 'timeout': throw new Error('timeout');
        case 'busy': throw new Error('login_in_progress');
        case 'unsupported': throw new Error('login_unsupported');
        case 'invalid-secret': throw new Error('login_invalid_secret');
        default: throw new Error('login_failed');
      }
    }
    const confirmed = await readStatus(state, ref, accountId, true);
    assertOwner(state);
    if (login.cancelled) throw new Error('login_cancelled');
    // The plugin could not say whether the sign-in worked: not a failed login, not a success.
    if (confirmed.failed) throw new AccountServiceUnreachableError('plugin-unavailable');
    if (confirmed.status?.state !== 'signed-in') throw new Error('login_failed');
    void refreshUsageAfterLogin(state, ref, accountId);
  } finally {
    if (state.logins.get(fullKey)?.accountId === accountId) state.logins.delete(fullKey);
    changed(ref.engineKey);
  }
}

/**
 * The plugin reports no quota while an account signs in, and that answer stays cached for a minute:
 * read it again in the background once the sign-in is confirmed, so the row fills in right away
 * (the read announces the change). A read started during the sign-in is waited out, not reused.
 */
async function refreshUsageAfterLogin(state: RuntimeState, ref: PluginEngineProviderRef, accountId: string): Promise<void> {
  await state.usageFlights.get(accountKey(ref.engineKey, accountId))?.catch(() => null);
  if (runtime !== state) return;
  await readUsage(state, ref, accountId, true).catch(() => null);
}

/**
 * Same commands as the built-in pool, for one provider of a plugin engine. Detection and connecting
 * a pre-existing CLI default login belong to the built-in providers only; creating a separate
 * provider starts from the engine's base provider id.
 */
export async function runPluginEngineAccountCommand(
  command: SubscriptionAccountCommand & { methodId?: string; secret?: string },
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
    // Views refresh on every load change: reads use the plugin's cached answers (one minute, five
    // seconds after a failed read), like the built-in pool, instead of calling the plugin each time.
    case 'read':
      return readPluginEnginePoolView(command.providerId, command.taskId, { retryStatus: command.retryStatus });
    case 'add': {
      if (!multi) throw new Error('Account not found');
      const pool = effectivePluginEnginePool(ref.engineKey);
      if (ref.suffix !== null && !pool.providers?.[ref.suffix]) throw new Error('Account not found');
      if (pool.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
      const method = methodFor(command.methodId);
      const accountId = newPluginEngineAccountId();
      try {
        await runLogin(state, ref, command.loginKey, accountId, true, method.id, command.secret);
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
        await runLogin(state, ref, command.loginKey, accountId, true, method.id, command.secret);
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
    case 'login': {
      if (!multi) throw new Error('Account not found');
      const pool = effectivePluginEnginePool(ref.engineKey);
      const account = requireAccount(pool, ref, command.accountId);
      if ((state.running.get(accountKey(ref.engineKey, account.id))?.size ?? 0) > 0) throw new Error('Account is in use');
      const method = methodFor(command.methodId);
      // Signing in as someone else does not count: keep the account out until its identity returns.
      // The identity shown last stands in when its saving has not happened yet.
      const shown = state.status.get(accountKey(ref.engineKey, account.id))?.status;
      const original = account.lastConfirmedIdentity ?? (shown?.state === 'signed-in' ? displayIdentity(shown) : undefined);
      await runLogin(state, ref, command.loginKey, account.id, false, method.id, command.secret, async () => {
        if (!original) return;
        await withPool(ref, current => ({
          ...current,
          accounts: current.accounts.map(entry => entry.id === account.id ? { ...entry, reloginIdentity: original } : entry),
        }));
        // A CLI still signed in as someone else answers a sign-in with "already signed in" and opens no
        // browser, so the login could never switch it: say so instead of failing the same way again.
        const before = await readStatus(state, ref, account.id, true);
        assertOwner(state);
        const current = before.status?.state === 'signed-in' ? displayIdentity(before.status) : undefined;
        if (current && current.toLowerCase() !== original.toLowerCase()) throw new Error('account_signed_in_elsewhere');
      });
      const identity = displayIdentity(state.status.get(accountKey(ref.engineKey, account.id))?.status);
      // No identity back cannot show it is the same account: the guard stays until it is.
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
      // Only Cindy stops using it: the account's directory, sign-in and history stay for its old tasks.
      await withPool(ref, current => {
        const placement = { ...current.placement };
        delete placement[command.accountId];
        return { ...current, accounts: current.accounts.filter(entry => entry.id !== command.accountId), placement };
      });
      clearPluginEngineAccountCapacity(ref.engineKey, command.accountId);
      const key = accountKey(ref.engineKey, command.accountId);
      const login = state.status.get(key)?.quotaLogin;
      if (login) login.recent = undefined;
      state.cooling.delete(key);
      state.coolingRecordedAt.delete(key);
      void clearPluginEngineAccountCooling(ref.engineKey, command.accountId);
      return readPluginEnginePoolView(command.providerId);
    }
    case 'reorder': {
      // 账号的先后(与订阅账号池同一个命令)：只在这些账号占着的位置里重排，别的账号原地不动。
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
      // The taken-out provider stays as an empty alias so its old tasks keep following their accounts.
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
      return readPluginEnginePoolView(pluginEngineProviderId(ref.engineKey));
    }
    default:
      throw new Error('Account not found');
  }
}

/** Test seam: forget runtime state (owner change does the same in production). */
export function resetPluginEngineAccountsRuntimeForTests(): void {
  runtime = null;
}
