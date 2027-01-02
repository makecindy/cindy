import type { AgentKind } from '@cindy/maker-core';
import { activeOwnerScopeKey } from '../../../../../desktop/src/main/appSessionState.js';
import { readTurnUsageResetAt } from '../../../../../desktop/src/main/goal-host/usageLimit.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { coolingScope, currentCooling, PROVIDER_GROUP_COOLING_SCOPE_CAP, PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
  type ProviderGroupCooling, type ProviderGroupPersistedCooling } from '../../../../../desktop/src/main/provider-group/cooling.js';
import { mergeCooling, readSubscriptionAccountCooling,
  type SubscriptionAccountCoolingStore } from '../../../../../desktop/src/main/provider-group/coolingStore.js';
import { decideProviderGroupFailure, providerGroupFailureSignals } from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import type { ProviderGroupRuntimePorts } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_LOCAL_PROVISIONAL_MS } from '../../../../../desktop/src/main/provider-group/router.js';
import { applyRouteWeightStep, fiveHourTightFor, pickRouteMember, routeMembersFull, routeSchedulingCandidates,
  type RouteWeightStep, type SchedulableMember } from '../../../../../desktop/src/main/provider-group/scheduler.js';
import { providerGroupMemberUsageState } from '../../../../../desktop/src/main/provider-group/usage.js';
import { apiKeyPoolAllowsAutoSwitch, apiKeyPoolMember, apiKeyPoolMembers, poolDispatchOrder } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { apiKeyEngineModel } from '../../../../../desktop/src/main/subscription-accounts/apiKeyModel.js';
import type { LegacyCodexAccountRunOptions } from '../../../../../desktop/src/main/subscription-accounts/legacyAccountAccessCore.js';
import { accountProviderId, pinnedOwnAccount, providerAccounts, readProviderStrategy, resolveSubscriptionPoolProvider,
  type SubscriptionPoolProviderRef } from '../../../../../desktop/src/main/subscription-accounts/placement.js';
import { poolReserveHold, poolReserveHoldError, type PoolReserveHold } from '../../../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { readAccountBinding, readLegacyCodexProviderId, readPool, writeAccountBindings } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { effectiveConcurrencyLimit } from '../../../../../desktop/src/shared/providerGroup.js';
import { DEFAULT_ROUTE_STRATEGY } from '../../../../../desktop/src/shared/routeStrategy.js';
import type { SubscriptionAccountConfig, SubscriptionPoolConfig, SubscriptionPoolScheduling,
  SubscriptionProvider } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import { PROVIDER_GROUP_REAL_TIMERS, type ProviderGroupBoundTimers } from './boundedSourceCore.js';
import { assertTaskApiKeyKept } from '../../removedApiKeyCore.js';
import type { AcquireMixedAccount } from './mixedPoolCore.js';

type Check = () => void;
type AcquireOptions = Parameters<AcquireMixedAccount>[4] & { keepBound?: boolean; probe?: true; planQuotaOnly?: boolean };
export type MixedAccountLease = NonNullable<Awaited<ReturnType<AcquireMixedAccount>>>
  & { readonly pinned: boolean; assertCurrent(): void; reserveForTask(taskId: string): void };
type Access = { remote: boolean; ownComputer: boolean };

export interface MixedSubscriptionFacts {
  authenticated: boolean;
  unavailable?: boolean;
  signingIn?: boolean;
  accountKey?: string;
  identity?: string;
  usage?: Parameters<typeof providerGroupMemberUsageState>[0];
  models?: readonly string[];
}

export interface MixedApiKeyFacts {
  hasKey(connectionId: string, agent: AgentKind): boolean;
  usable(connectionId: string, engineModel: string, agent: AgentKind): boolean;
  unavailable(connectionId: string, agent: AgentKind): boolean;
  revision(connectionId: string): number;
}

export interface MixedCoolingStore extends SubscriptionAccountCoolingStore {
  epoch(): number;
}

export interface MixedAccountPorts {
  kind?: SubscriptionProvider;
  subscription?(accountId: string, check: Check, fresh?: boolean, reservePercent?: number): Promise<MixedSubscriptionFacts | null>;
  knownSubscription?(accountId: string): MixedSubscriptionFacts | null;
  coolingStore?: MixedCoolingStore;
  apiKeys: MixedApiKeyFacts;
  routeAllows(providerId: string, model: string, access: Access): boolean;
  legacyCanRun(providerId: string, model: string, options: LegacyCodexAccountRunOptions): boolean;
  assertWritable(): void;
  now?(): number;
  changed?(providerId: string): void;
  timers?: ProviderGroupBoundTimers;
  credential?(accountId: string): string | undefined;
  rejectCredential?(accountId: string, failure: { owner: string; credential?: string }): void;
}

interface Request extends Access {
  ref: SubscriptionPoolProviderRef;
  model: string;
  agent: AgentKind;
  resuming: boolean;
  exclude: ReadonlySet<string>;
  reservePercent: number;
  accountId?: string;
  binding?: { accountId: string; via?: string };
  keys: readonly string[];
  selectionProvider: string;
  needsModels: boolean;
  creditsFallback: boolean;
  control: boolean;
  keepBound: boolean;
  planQuotaOnly: boolean;
}

interface Member extends SchedulableMember {
  id: string;
  connectionId?: string;
  accountKey?: string;
  authenticated: boolean;
  unavailable: boolean;
  signingIn: boolean;
  belowReserve: boolean;
  reserveHold?: PoolReserveHold;
  planQuotaCooling: boolean;
  retryAt?: number | null;
}

export const MIXED_ACCOUNT_CLOSE_WAIT_MS = 5_000;

const NO_ACCOUNT = 'No subscription account is available';
const FULL = '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit';
const CHANGED = 'The task subscription account changed';
const API_UNAVAILABLE = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable';
const DISCONNECTED = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected';
export const LOGIN_REQUIRED = '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login';
const LIMITED = '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset';
const POOL_LIMITED = '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model';
export const SIGNING_IN = '[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in';

function refused(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Mixed pool account cannot be proved');
}

export function defaultAccountBound(kind: SubscriptionProvider, pool: Pick<SubscriptionPoolConfig, 'legacyCodexDefault'>): boolean {
  return isNativeProviderAuthBound(kind, { repair: false })
    && (kind !== 'openai' || pool.legacyCodexDefault === true || isNativeProviderAuthSharedSystemCredential('openai', { repair: false }));
}

function limited(message: string, until: number | null | undefined, at: number, extra = ''): Error {
  return new Error(message + (until && Number.isFinite(until) && until > at ? `\nresetAtMs=${until}` : '') + extra);
}

function expectedLogin(kind: SubscriptionProvider, account: SubscriptionAccountConfig | undefined): { identity: string; accountKey?: string } | undefined {
  return account?.linkedLogin ?? (kind === 'anthropic' && account?.reloginIdentity ? { identity: account.reloginIdentity } : undefined);
}

function proven(kind: SubscriptionProvider, account: SubscriptionAccountConfig, pool: SubscriptionPoolConfig, info: MixedSubscriptionFacts): MixedSubscriptionFacts {
  if (account.id === 'default' && !defaultAccountBound(kind, pool)) return { authenticated: false };
  const linked = expectedLogin(kind, account);
  if (!linked || !info.authenticated || (info.identity?.trim().toLowerCase() === linked.identity.toLowerCase()
    && (linked.accountKey === undefined || info.accountKey === linked.accountKey))) return info;
  return { authenticated: false, identity: linked.identity };
}

function bare(model: string | undefined): string | undefined {
  return model?.replace(/^chatgpt\//, '') || undefined;
}

function unseen(value: ProviderGroupCooling | undefined, seen: readonly ProviderGroupCooling[]): ProviderGroupCooling | undefined {
  if (value === undefined || typeof value === 'number') return value === undefined || seen.includes(value) ? undefined : value;
  const kept = Object.entries(value).filter(([scope, until]) =>
    !seen.some(raw => typeof raw === 'number' ? scope === '' && raw === until : raw[scope] === until));
  return kept.length ? Object.fromEntries(kept) : undefined;
}

function withoutSeen(kind: SubscriptionProvider, current: ProviderGroupPersistedCooling, removing: ReadonlyMap<string, readonly ProviderGroupCooling[]>) {
  const members = current[kind];
  if (!members || !removing.size) return current;
  const next = { ...members };
  for (const [id, seen] of removing) {
    const value = unseen(next[id], seen);
    if (value === undefined) delete next[id];
    else next[id] = value;
  }
  const result: ProviderGroupPersistedCooling = { ...current, [kind]: next };
  if (!Object.keys(next).length) delete result[kind];
  return result;
}

export function createMixedAccountAllocator(ports: MixedAccountPorts) {
  const kind = ports.kind ?? 'openai';
  const owner = activeOwnerScopeKey();
  const running = new Map<string, Set<symbol>>();
  const pendingStarts = new Map<string, { accountId: string; token: symbol; until: number }>();
  const lastPicked = new Map<string, string>();
  const weights = new Map<string, Map<string, number>>();
  const cooling = new Map<string, Record<string, number>>();
  const authCooling = new Map<string, number>();
  const legacyCooling = new Map<string, { owner: string; raw: number; scopes: Record<string, number> }>();
  const known = new Map<string, MixedSubscriptionFacts>();
  const pausedReads = new Set<string>();
  const cleared = new Map<string, number>();
  let clearedAll = 0;
  const clears = (id: string) => clearedAll + (cleared.get(id) ?? 0);
  const hidden = new Map<string, ProviderGroupCooling[]>();
  const removals = new Map<string, ProviderGroupCooling[]>();
  const saves = new Map<string, { id: string; scope: string; until: number; cleared: number; epoch: number }>();
  let epoch = ports.coolingStore?.epoch();
  let flushing = false;
  let again = false;
  let closed = false;
  let abandoned = false;
  let closing: Promise<void> | undefined;
  let flight: Promise<void> = Promise.resolve();
  const now = () => ports.now?.() ?? Date.now();
  const live = () => { if (closed || activeOwnerScopeKey() !== owner) refused(); };
  const changed = (providerId: string) => { if (!closed) ports.changed?.(providerId); };
  function dropPendingStart(key: string) {
    const pending = pendingStarts.get(key);
    if (!pending) return;
    pendingStarts.delete(key);
    if (running.get(pending.accountId)?.delete(pending.token)) changed(accountProviderId(kind, pending.accountId));
  }
  const runningOf = (id: string) => {
    for (const [key, pending] of [...pendingStarts]) if (pending.until <= now()) dropPendingStart(key);
    return running.get(id)?.size ?? 0;
  };

  function remember(id: string, info: MixedSubscriptionFacts | null | undefined, pool = readPool(kind)) {
    const account = pool?.accounts.find(entry => entry.id === id);
    const value = info && account && pool ? proven(kind, account, pool, info) : undefined;
    if (value) known.set(id, value);
    else known.delete(id);
    return value;
  }

  function scopedAccounts(accounts: readonly SubscriptionAccountConfig[], selection: string, ref: SubscriptionPoolProviderRef) {
    return poolDispatchOrder(selection, [...providerAccounts(ref.kind, [...accounts], selection), ...(kind === 'openai' ? apiKeyPoolMembers(selection) : [])]);
  }

  function routeAdmits(request: Request, id: string, model: string) {
    return (!request.remote || id === request.ref.providerId || ports.routeAllows(request.ref.providerId, model, request))
      && ports.routeAllows(id, model, request);
  }

  function apiAllowed(request: Request, connectionId: string) {
    return ports.apiKeys.hasKey(connectionId, request.agent)
      && ports.apiKeys.usable(connectionId, apiKeyEngineModel(request.model, request.agent), request.agent)
      && routeAdmits(request, connectionId, request.model);
  }

  function legacyCanRun(request: Request, id: string, change: { newRoute: boolean; modelSwitch?: boolean }, model = request.model) {
    const imported = readLegacyCodexProviderId(id);
    return !imported || ports.legacyCanRun(imported, model, { remote: request.remote, ownComputer: request.ownComputer, ...change });
  }

  function supportsModel(id: string, facts: MixedSubscriptionFacts | undefined, model: string) {
    if (readLegacyCodexProviderId(id)) return true;
    const wanted = bare(model);
    return !!facts?.models?.some(entry => bare(entry) === wanted);
  }

  const usageOf = (info: MixedSubscriptionFacts | null | undefined, model: string | undefined, at: number) =>
    providerGroupMemberUsageState(info?.usage ?? {}, bare(model), at, kind === 'openai' ? 'codex' : 'claude-code');

  function profileKey(id: string) {
    const info = known.get(id);
    const identity = info?.authenticated && !info.unavailable ? info.accountKey : undefined;
    return JSON.stringify([accountProviderId(kind, id), identity ? 'identity' : 'profile', identity ?? id]);
  }

  function peers(id: string) {
    const accounts = readPool(kind)?.accounts ?? [];
    if (!accounts.some(account => account.id === id)) return [id];
    const key = profileKey(id);
    return accounts.filter(account => profileKey(account.id) === key).map(account => account.id);
  }

  function persistedCooling() {
    try { return (ports.coolingStore ? ports.coolingStore.read() : readSubscriptionAccountCooling())[kind] ?? {}; } catch { return {}; }
  }

  function localCooling(id: string, at: number) {
    const scopes = currentCooling(cooling.get(id), at);
    if (Object.keys(scopes).length) cooling.set(id, scopes);
    else cooling.delete(id);
    return scopes;
  }

  function writable() {
    try {
      ports.assertWritable();
      return true;
    } catch {
      return false;
    }
  }

  function flush() {
    const store = ports.coolingStore;
    if (!store || abandoned) return;
    if (flushing) {
      again = true;
      return;
    }
    flushing = true;
    flight = (async () => {
      try {
        do {
          again = false;
          syncEpoch();
          const at = store.epoch();
          const fresh = (entry: { id: string; cleared: number }) => clears(entry.id) === entry.cleared;
          const batch = [...saves.values()].filter(entry => entry.epoch === at && fresh(entry));
          saves.clear();
          const removing = new Map(removals);
          if (!batch.length && !removing.size) break;
          const guard = () => {
            if (abandoned || activeOwnerScopeKey() !== owner || store.epoch() !== at) refused();
            ports.assertWritable();
          };
          try {
            await store.update(current => {
              const delta: Record<string, Record<string, number>> = {};
              for (const entry of batch) {
                if (closed || !fresh(entry)) continue;
                const scopes = delta[entry.id] ??= {};
                scopes[entry.scope] = Math.max(scopes[entry.scope] ?? 0, entry.until);
              }
              return mergeCooling(withoutSeen(kind, current, removing), Object.keys(delta).length ? { [kind]: delta } : {}, now());
            }, guard);
            for (const [id, seen] of removing) if (removals.get(id) === seen) removals.delete(id);
          } catch {
            for (const entry of batch) {
              const key = JSON.stringify([entry.id, entry.scope]);
              if (!saves.has(key) && fresh(entry)) saves.set(key, entry);
            }
            break;
          }
        } while (again && !abandoned);
      } finally {
        flushing = false;
      }
    })();
  }

  function clearable() {
    if (activeOwnerScopeKey() !== owner) return false;
    syncEpoch();
    return removals.size > 0 && writable();
  }

  async function finishClears() {
    if (flushing) await flight;
    if (!clearable()) return;
    flush();
    await flight;
  }

  function shut(): Promise<void> {
    closed = true;
    running.clear();
    pendingStarts.clear();
    pausedReads.clear();
    saves.clear();
    const abandon = () => {
      abandoned = true;
      removals.clear();
    };
    if (!clearable()) {
      abandon();
      return Promise.resolve();
    }
    const timers = ports.timers ?? PROVIDER_GROUP_REAL_TIMERS;
    return new Promise(resolve => {
      const limit = timers.set(() => done(), MIXED_ACCOUNT_CLOSE_WAIT_MS);
      const done = () => {
        timers.clear(limit);
        abandon();
        resolve();
      };
      void finishClears().then(done, done);
    });
  }

  function save(id: string, scope: string, until: number) {
    const store = ports.coolingStore;
    if (!store) return;
    const key = JSON.stringify([id, scope]);
    const entry = { id, scope, until, cleared: clears(id), epoch: store.epoch() };
    const previous = saves.get(key);
    saves.set(key, previous && previous.cleared === entry.cleared && previous.epoch === entry.epoch
      ? { ...entry, until: Math.max(previous.until, until) } : entry);
    flush();
  }

  function syncEpoch() {
    const store = ports.coolingStore;
    if (!store || store.epoch() === epoch || !writable()) return;
    epoch = store.epoch();
    removals.clear();
    hidden.clear();
    const at = now();
    const persisted = persistedCooling();
    for (const [id, scopes] of [...cooling]) {
      const disk = storedCooling(id, persisted[id], at);
      const kept = Object.entries(currentCooling(scopes, at)).filter(([scope, until]) => (disk[scope] ?? 0) >= until);
      if (kept.length) cooling.set(id, Object.fromEntries(kept));
      else cooling.delete(id);
    }
    for (const id of [...authCooling.keys()]) if (!((cooling.get(id)?.[''] ?? 0) > at)) authCooling.delete(id);
  }

  function storedCooling(id: string, value: ProviderGroupCooling | undefined, at: number) {
    if (typeof value !== 'number') {
      legacyCooling.delete(id);
      const mask = hidden.get(id)?.filter(raw => Object.keys(currentCooling(raw, at)).length > 0);
      if (mask?.length) hidden.set(id, mask);
      else hidden.delete(id);
      return currentCooling(mask?.length ? unseen(value, mask) : value, at);
    }
    const scope = activeOwnerScopeKey();
    let entry = legacyCooling.get(id);
    if (!entry || entry.owner !== scope || entry.raw !== value) {
      entry = { owner: scope, raw: value, scopes: currentCooling(value, at) };
      legacyCooling.set(id, entry);
    }
    return currentCooling(entry.scopes, at);
  }

  function coolingOf(id: string, model: string | undefined) {
    const at = now();
    const persisted = persistedCooling();
    const merged: Record<string, number> = {};
    for (const peer of peers(id)) {
      for (const scopes of [storedCooling(peer, persisted[peer], at), localCooling(peer, at)]) {
        for (const [scope, until] of Object.entries(scopes)) merged[scope] = Math.max(merged[scope] ?? 0, until);
      }
    }
    const scope = coolingScope(bare(model));
    const until = Math.max(merged[''] ?? 0, merged[scope] ?? 0);
    return until > at ? { until, modelLimited: Boolean(scope && merged[scope]) } : undefined;
  }

  function authCooled(id: string, at: number) {
    return peers(id).some(peer => (authCooling.get(peer) ?? 0) > at);
  }

  function memoryCooled(id: string, at: number) {
    return Object.keys(localCooling(id, at)).length > 0 || (authCooling.get(id) ?? 0) > at;
  }

  function clearCooling(provider: SubscriptionProvider, accountId: string | null) {
    if (provider !== kind || closed || activeOwnerScopeKey() !== owner) return;
    syncEpoch();
    if (accountId === null) clearedAll++;
    const at = now();
    const persisted = persistedCooling();
    const ids = accountId !== null ? [accountId]
      : [...new Set([...cooling.keys(), ...authCooling.keys(), ...legacyCooling.keys(), ...Object.keys(persisted)])];
    const providers = new Set<string>();
    for (const id of ids) {
      const raw = persisted[id];
      const active = memoryCooled(id, at)
        || ((ports.coolingStore || typeof raw === 'number') && Object.keys(storedCooling(id, raw, at)).length > 0);
      cooling.delete(id);
      authCooling.delete(id);
      if (typeof raw === 'number') legacyCooling.set(id, { owner: activeOwnerScopeKey(), raw, scopes: {} });
      else legacyCooling.delete(id);
      cleared.set(id, (cleared.get(id) ?? 0) + 1);
      if (raw !== undefined && ports.coolingStore) {
        hidden.set(id, [...hidden.get(id) ?? [], raw]);
        removals.set(id, [...removals.get(id) ?? [], raw]);
      }
      if (active) providers.add(accountProviderId(kind, id));
    }
    flush();
    for (const providerId of providers) changed(providerId);
  }

  function blockReason(request: Pick<Request, 'model' | 'agent'>, account: Pick<SubscriptionAccountConfig, 'id'>, facts: ReadonlyMap<string, MixedSubscriptionFacts>) {
    const api = apiKeyPoolMember(account.id);
    if (api) return ports.apiKeys.unavailable(api.connectionId, request.agent) ? 'unusable' : null;
    if (coolingOf(account.id, request.model)) return 'unusable';
    const info = facts.get(account.id);
    if (!info || info.unavailable) return null;
    if (!info.authenticated) return 'unusable';
    if (request.model && info.models && !supportsModel(account.id, info, request.model)) return 'unusable';
    return usageOf(info, request.model, now()).limited ? 'plan-exhausted' : null;
  }

  function hasOtherAccount(accountId: string): boolean {
    if (closed || activeOwnerScopeKey() !== owner) return false;
    syncEpoch();
    const pool = readPool(kind);
    const providerId = accountProviderId(kind, accountId);
    if (!pool || (pool.disconnected && providerId === kind)) return false;
    const open = providerAccounts(kind, pool.accounts, providerId).filter(account => !account.paused);
    if (!open.some(account => account.id === accountId)) return false;
    for (const account of open) {
      const info = ports.knownSubscription?.(account.id);
      if (info) remember(account.id, info, pool);
    }
    return new Set(open.map(account => profileKey(account.id))).size >= 2;
  }

  function holdsReserve(request: Request, accountId: string, facts: ReadonlyMap<string, MixedSubscriptionFacts>) {
    if (apiKeyPoolMember(accountId)) return false;
    const info = facts.get(accountId);
    return !!info?.authenticated && !info.unavailable
      && poolReserveHold(kind, info.usage, request.model, request.reservePercent, now()) !== null;
  }

  function freshUnusable(request: Request, account: SubscriptionAccountConfig | undefined, facts: ReadonlyMap<string, MixedSubscriptionFacts>) {
    if (!account || request.resuming || request.keepBound || request.accountId) return false;
    if (request.exclude.has(account.id)) return true;
    if (apiKeyPoolMember(account.id)) return false;
    const info = facts.get(account.id);
    if (!info || info.signingIn || info.unavailable || !info.authenticated) return true;
    if (request.needsModels && !supportsModel(account.id, info, request.model)) return true;
    return !legacyCanRun(request, account.id, { newRoute: true }) || holdsReserve(request, account.id, facts);
  }

  function prepare(providerId: string, model: string, keys: readonly string[], options: AcquireOptions, control = false): Request {
    live();
    syncEpoch();
    if (saves.size || removals.size) flush();
    const ref = resolveSubscriptionPoolProvider(providerId);
    if (!ref || ref.kind !== kind || (kind === 'openai' && options.keepBound === undefined && (!model || control)) || options.includeApiKeys !== true) refused();
    const pool = readPool(kind) ?? refused();
    if (kind === 'openai' && !options.accountId) assertTaskApiKeyKept(keys, ref.providerId);
    const found = keys.map(key => readAccountBinding(key, kind)).filter(entry => entry !== undefined);
    let binding: (typeof found)[number] | undefined = found[0];
    if (found.some(entry => entry.accountId !== binding?.accountId)) throw new Error(CHANGED);
    if (binding && !options.accountId && ref.providerId !== (binding.via ?? kind)
      && accountProviderId(kind, binding.accountId) !== ref.providerId) {
      if (options.resuming) throw new Error(CHANGED);
      binding = undefined;
    }
    let accountId = options.accountId;
    if (!binding && !accountId) {
      const own = pinnedOwnAccount(ref);
      if (own && (ref.providerId !== kind || options.resuming)) accountId = own;
    }
    const target = accountId ?? binding?.accountId;
    const selectionProvider = target ? accountProviderId(kind, target) : ref.providerId;
    if (pool.disconnected && selectionProvider === kind) throw new Error('Subscription provider was disconnected');
    return {
      ref, model, keys, agent: options.agent, remote: options.remote, ownComputer: options.ownComputer,
      resuming: options.resuming, exclude: new Set(options.exclude), reservePercent: options.reservePercent ?? 0,
      ...(accountId ? { accountId } : {}), ...(binding ? { binding } : {}),
      selectionProvider, needsModels: kind === 'openai' && !options.resuming && !control && !!model, creditsFallback: kind === 'openai',
      control, keepBound: options.keepBound === true, planQuotaOnly: options.planQuotaOnly === true,
    };
  }

  async function readFacts(request: Request, check: Check, dispatching = false) {
    const pool = readPool(kind) ?? refused();
    const target = request.accountId ?? request.binding?.accountId;
    const scoped = scopedAccounts(pool.accounts, request.selectionProvider, request.ref).filter(account => !apiKeyPoolMember(account.id));
    const only = target && (request.keepBound || request.control);
    const ids = scoped.filter(account => only ? account.id === target : !account.paused || account.id === target).map(account => account.id);
    const paused = scoped.filter(account => account.paused && account.id !== target).map(account => account.id);
    const facts = new Map<string, MixedSubscriptionFacts>();
    const read = ports.subscription;
    const cached = ports.knownSubscription;
    if (read) {
      if (cached && paused.length) {
        const at = now();
        const persisted = persistedCooling();
        for (const id of paused) {
          if (!cached(id) && (memoryCooled(id, at) || Object.keys(storedCooling(id, persisted[id], at)).length > 0)) pausedRead(id, read, check);
        }
      }
      const results = await Promise.allSettled(ids.map(async id => id === 'default' && !defaultAccountBound(kind, pool)
        ? { authenticated: false } : await read(id, check, dispatching && pool.accounts.some(account => account.id === id && account.linkedLogin !== undefined), request.reservePercent)));
      check();
      live();
      const latest = readPool(kind);
      results.forEach((entry, index) => {
        const value = remember(ids[index]!, entry.status === 'fulfilled' ? entry.value : null, latest);
        if (value) facts.set(ids[index]!, value);
      });
      if (cached) {
        for (const id of paused) {
          const info = cached(id);
          if (info) remember(id, info, latest);
        }
      }
    }
    return facts;
  }

  function pausedRead(id: string, read: NonNullable<MixedAccountPorts['subscription']>, check: Check) {
    if (pausedReads.has(id)) return;
    pausedReads.add(id);
    void (async () => {
      try { await read(id, check); } catch { } finally { pausedReads.delete(id); }
    })();
  }

  function plan(request: Request, facts: ReadonlyMap<string, MixedSubscriptionFacts>) {
    live();
    const latest = readPool(kind);
    if (!latest || (latest.disconnected && request.selectionProvider === kind)) throw new Error('Subscription accounts changed');
    const group = scopedAccounts(latest.accounts, request.selectionProvider, request.ref);
    const distinct = new Set(group.filter(account => !account.paused).map(account => profileKey(account.id))).size;
    const { binding } = request;
    const target = request.accountId ?? binding?.accountId;
    const bound = binding && group.find(account => account.id === binding.accountId);
    const fresh = !request.resuming && !request.keepBound && !request.control;
    const freshPaused = fresh && !!binding && (!bound || bound.paused === true);
    const reason = fresh && !freshPaused && bound && !request.accountId ? blockReason(request, bound, facts) : null;
    const freshExcluded = fresh && !freshPaused && !!bound && !request.accountId && request.exclude.has(bound.id);
    const freshBlocked = !freshPaused && (reason !== null || freshExcluded || freshUnusable(request, bound, facts));
    const planQuotaOnly = request.planQuotaOnly || reason === 'plan-exhausted'
      || (kind === 'openai' && freshBlocked && !!bound && holdsReserve(request, bound.id, facts));
    const at = now();
    const build = (rebind: boolean, credits: boolean): Member[] => group.map(account => {
      const api = apiKeyPoolMember(account.id);
      const base = { key: account.id, id: account.id, paused: account.paused && !(request.control && account.id === target), weight: account.weight,
        running: runningOf(account.id), limit: request.control ? Number.POSITIVE_INFINITY : effectiveConcurrencyLimit(account) };
      if (api) {
        const usable = !planQuotaOnly && apiAllowed(request, api.connectionId);
        return { ...base, connectionId: api.connectionId, usable, authenticated: usable, unavailable: !usable,
          signingIn: false, belowReserve: false, planQuotaCooling: false };
      }
      const info = facts.get(account.id);
      const identity = info ?? known.get(account.id);
      const usage = usageOf(info, request.model, at);
      const cooled = !request.control && info?.authenticated && (!binding || rebind) && distinct >= 2 ? coolingOf(account.id, request.model) : undefined;
      const admissible = !info?.signingIn && info?.authenticated === true && !info.unavailable
        && (!request.needsModels || supportsModel(account.id, info, request.model))
        && legacyCanRun(request, account.id, { newRoute: (!binding || rebind) && !request.resuming });
      const authHeld = cooled !== undefined && authCooled(account.id, at);
      const hold = poolReserveHold(kind, info?.usage, request.model, request.reservePercent, at);
      const reserveHold = hold === 'quotaUnreadable' && !admissible ? null : hold;
      const belowReserve = reserveHold !== null;
      return {
        ...base,
        ...(identity?.authenticated && !identity.unavailable && identity.accountKey ? { accountKey: identity.accountKey } : {}),
        usable: admissible && (request.control || (!belowReserve && (!usage.limited || (credits && kind === 'openai')) && !cooled)),
        authenticated: info?.authenticated === true,
        unavailable: !info || info.unavailable === true,
        signingIn: info?.signingIn === true,
        belowReserve,
        ...(reserveHold ? { reserveHold } : {}),
        ...(kind === 'anthropic' && info?.authenticated && !info.unavailable && !info.signingIn && (usage.limited || cooled?.modelLimited)
          ? { retryAt: usage.limited && !usage.resetAtMs ? null : Math.max(usage.limited ? usage.resetAtMs ?? 0 : 0, cooled?.until ?? 0) } : {}),
        planQuotaCooling: !account.paused && admissible && !usage.limited && cooled !== undefined && !cooled.modelLimited && !authHeld,
        urgency: usage.urgency,
        fiveHourTight: usage.fiveHourTight,
        fiveHourLeft: usage.fiveHourLeft,
        ...(usage.minWindowLeft !== undefined ? { minWindowLeft: usage.minWindowLeft } : {}),
        headroom: usage.headroom,
      };
    });
    if (binding && request.accountId && binding.accountId !== request.accountId) throw new Error(CHANGED);
    const rebinding = freshPaused || freshBlocked;
    let pinned = (rebinding ? undefined : binding?.accountId) ?? request.accountId;
    const exclude = freshBlocked ? new Set([...request.exclude, bound!.id]) : request.exclude;
    const strategy = request.selectionProvider === kind ? latest.strategy
      : readProviderStrategy(request.selectionProvider) ?? DEFAULT_ROUTE_STRATEGY;
    const counters = weights.get(request.selectionProvider);
    const candidates = (entries: readonly Member[]) => {
      let last = lastPicked.get(request.selectionProvider);
      const excluded = new Set(exclude);
      const groups = new Map<string, Member[]>();
      for (const entry of entries) {
        const key = entry.accountKey ? `identity:${entry.accountKey}` : `profile:${entry.id}`;
        groups.set(key, [...groups.get(key) ?? [], entry]);
      }
      const merged = [...groups.values()].map(peers => {
        const head = peers.find(peer => peer.usable && !peer.paused) ?? peers[0]!;
        if (peers.some(peer => exclude.has(peer.id))) excluded.add(head.id);
        if (peers.some(peer => peer.id === last)) last = head.id;
        return { ...head, running: peers.reduce((sum, peer) => sum + peer.running, 0),
          limit: Math.min(...peers.map(peer => peer.limit)), weight: peers[0]!.weight };
      });
      return { candidates: merged, exclude: excluded, lastPicked: last,
        keepUnknownQuota: kind === 'openai' && apiKeyPoolMembers(request.selectionProvider).length > 0 };
    };
    let members = build(rebinding, pinned !== undefined);
    let grouped = candidates(members);
    const protectedPlan = routeMembersFull(grouped.candidates.filter(member => !member.connectionId), grouped)
      || members.some(member => member.planQuotaCooling);
    if (pinned === undefined && !protectedPlan && !planQuotaOnly && request.creditsFallback
      && routeSchedulingCandidates(grouped.candidates, strategy, grouped).length === 0) {
      members = build(rebinding, true);
      grouped = candidates(members);
    }
    return {
      members, grouped, strategy, counters,
      schedule(): SubscriptionPoolScheduling | null {
        if (strategy === 'weighted' && !request.reservePercent) return null;
        const open = routeSchedulingCandidates(grouped.candidates, strategy, grouped);
        const chosen = pickRouteMember(grouped.candidates, strategy, { ...grouped, weightCounters: counters }).key;
        const next = open.find(member => member.key === chosen);
        return { version: 1, accounts: next && pinned === undefined ? open.length : 0, running: next?.running ?? 0,
          totalRunning: grouped.candidates.reduce((sum, member) => sum + member.running, 0),
          full: pinned === undefined && routeMembersFull(grouped.candidates, grouped),
          urgency: next?.urgency ?? null, fiveHourTight: next ? fiveHourTightFor(next) : false, headroom: next?.headroom ?? null,
          ...(next?.minWindowLeft !== undefined ? { minWindowLeft: next.minWindowLeft } : {}) };
      },
      pick(): { selected: string; pinned: boolean; step?: RouteWeightStep } {
        const picked = pinned === undefined ? pickRouteMember(grouped.candidates, strategy, { ...grouped, weightCounters: counters }) : null;
        let choice = pinned ?? picked?.key ?? null;
        if (freshBlocked && !freshExcluded && !choice) {
          members = build(false, true);
          pinned = bound!.id;
          choice = pinned;
        }
        const member = members.find(entry => entry.id === choice);
        if (!choice && pinned === undefined && routeMembersFull(grouped.candidates, grouped)) throw new Error(FULL);
        if (!choice || !member || !member.usable || member.paused) {
          const reserve = member ? [member] : members.filter(entry => !entry.paused && !grouped.exclude.has(entry.id));
          const holds = reserve.flatMap(entry => entry.reserveHold ? [entry.reserveHold] : []);
          if (holds.length) throw poolReserveHoldError(holds);
          if (pinned === undefined) {
            const active = members.filter(entry => !entry.paused && !grouped.exclude.has(entry.id));
            const full = active.filter(entry => entry.retryAt !== undefined);
            const signedOut = active.filter(entry => !entry.authenticated && !entry.unavailable && !entry.signingIn);
            if (!full.length || full.length + signedOut.length !== active.length) throw new Error(NO_ACCOUNT);
            throw limited(POOL_LIMITED, Math.min(...full.map(entry => entry.retryAt ?? Infinity)), at,
              signedOut.length ? '\notherAccountSignedOut=true' : '');
          }
          if (!member || (member.unavailable && !member.connectionId))
            throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
          if (member.signingIn) throw new Error(SIGNING_IN);
          if (!member.authenticated) throw new Error(member.connectionId ? API_UNAVAILABLE : LOGIN_REQUIRED);
          if (member.retryAt !== undefined && !member.paused) throw limited(LIMITED, member.retryAt, at);
          throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account cannot be used for this request');
        }
        return { selected: choice, pinned: pinned !== undefined, ...(picked?.weightStep ? { step: picked.weightStep } : {}) };
      },
    };
  }

  function lease(request: Request, selected: string, pinned: boolean, check: Check): MixedAccountLease {
    const api = apiKeyPoolMember(selected);
    const revision = api ? ports.apiKeys.revision(api.connectionId) : undefined;
    const token = Symbol(selected);
    const generation = clears(selected);
    const active = running.get(selected) ?? new Set<symbol>();
    let released = false;
    let handedOff = false;
    const disconnected = (pool: SubscriptionPoolConfig | null) => !pool
      || (pool.disconnected === true && accountProviderId(kind, selected) === kind)
      || !pool.accounts.some(account => account.id === selected)
      || (selected === 'default' && !defaultAccountBound(kind, pool));
    const assertCurrent = (model = request.model, modelSwitch = false) => {
      live();
      if (released) refused();
      if (api) {
        const member = apiKeyPoolMember(selected);
        const detached = !request.remote && member?.providerId === api.connectionId
          && request.keys.some(key => readAccountBinding(key, 'openai')?.accountId === selected);
        if ((member?.providerId !== request.selectionProvider && !detached) || member?.connectionId !== api.connectionId
          || ports.apiKeys.revision(api.connectionId) !== revision || !ports.apiKeys.hasKey(api.connectionId, request.agent)
          || !routeAdmits(request, api.connectionId, model)
          || (modelSwitch && !ports.apiKeys.usable(api.connectionId, apiKeyEngineModel(model, request.agent), request.agent)))
          throw new Error(API_UNAVAILABLE);
        return;
      }
      if (disconnected(readPool(kind))) throw new Error(DISCONNECTED);
      if ((request.remote || modelSwitch) && !legacyCanRun(request, selected, { newRoute: false, modelSwitch }, model))
        throw new Error(request.remote ? 'Subscription account remote access was revoked' : 'Subscription account does not allow this model');
    };
    const config = () => readPool(kind)?.accounts.find(entry => entry.id === selected);
    const linkedLogin = () => expectedLogin(kind, config());
    const assertIdentity = (info: MixedSubscriptionFacts | undefined) => {
      const linked = linkedLogin();
      if (linked && (!info?.authenticated || info.identity?.trim().toLowerCase() !== linked.identity.toLowerCase()
        || (linked.accountKey !== undefined && info.accountKey !== linked.accountKey)))
        throw new Error(LOGIN_REQUIRED);
    };
    const linked = !api && config()?.linkedLogin !== undefined;
    const credential = api ? undefined : ports.credential?.(selected);
    const handle: MixedAccountLease = {
      accountId: selected,
      pinned,
      assertCurrent: () => assertCurrent(),
      ...(api ? { apiConnectionId: api.connectionId } : {}),
      assertDispatchable(model?: string) {
        assertCurrent(model, model !== undefined && model !== request.model);
        const account = api ? apiKeyPoolMember(selected) : config();
        if (account?.paused)
          throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
        if (api && ports.apiKeys.unavailable(api.connectionId, request.agent)) throw new Error(API_UNAVAILABLE);
        if (api) return;
        const latest = ports.knownSubscription?.(selected);
        const info = kind === 'anthropic' ? latest ?? known.get(selected) : known.get(selected);
        if ((ports.knownSubscription ? latest : info)?.signingIn) throw new Error(SIGNING_IN);
        assertIdentity(kind === 'anthropic' && config()?.reloginIdentity && ports.knownSubscription ? latest ?? undefined : info);
        if (kind !== 'anthropic' || !info || info.unavailable) return;
        const usage = usageOf(info, model ?? request.model, now());
        if (usage.limited) throw limited(LIMITED, usage.resetAtMs, now());
      },
      ...(linked ? {
        async verifyLinkedLogin() {
          assertCurrent();
          const info = ports.subscription ? await ports.subscription(selected, check, true) : null;
          check();
          assertCurrent();
          assertIdentity(remember(selected, info));
        },
      } : {}),
      async bind(keys, beforeWrite) {
        assertCurrent();
        await writeAccountBindings(keys, kind, selected, request.ref.providerId, () => {
          assertCurrent();
          beforeWrite?.();
          ports.assertWritable();
        });
        assertCurrent();
      },
      running(value) {
        if (released) return;
        const before = active.has(token);
        if (value) active.add(token);
        else active.delete(token);
        if (before !== active.has(token)) changed(request.ref.providerId);
      },
      reserveForTask(taskId) {
        assertCurrent();
        if (request.control || readAccountBinding(`task:${taskId}`, kind)?.accountId !== selected)
          throw new Error('Cannot transfer the subscription account reservation');
        const key = `task:${taskId}`;
        dropPendingStart(key);
        active.add(token);
        pendingStarts.set(key, { accountId: selected, token, until: now() + PROVIDER_GROUP_LOCAL_PROVISIONAL_MS });
        handedOff = true;
      },
      release() {
        if (released) return;
        released = true;
        if (handedOff) return;
        const freed = active.delete(token);
        if (!active.size && running.get(selected) === active) running.delete(selected);
        if (freed) changed(request.ref.providerId);
      },
      observeFailure(error, failedModel, phase) {
        try { assertCurrent(); } catch { return false; }
        const signals = providerGroupFailureSignals(error);
        const decision = decideProviderGroupFailure(signals, phase);
        if (decision.action !== 'switch') return false;
        if (api) return decision.cause === 'auth' || decision.cause === 'usage-limit' || decision.cause === 'overload';
        if (decision.cause === 'auth' && (credential !== undefined || kind === 'anthropic'))
          ports.rejectCredential?.(selected, { owner, ...(credential !== undefined ? { credential } : {}) });
        if (!decision.cool) return true;
        if (ports.coolingStore && clears(selected) !== generation) return true;
        syncEpoch();
        const at = now();
        const usageLimit = decision.cause === 'usage-limit';
        const resetAt = usageLimit ? readTurnUsageResetAt(signals, at) : null;
        const until = !usageLimit ? at + PROVIDER_GROUP_FAILURE_COOLDOWN_MS
          : resetAt !== null && resetAt > at ? resetAt : at + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
        const scope = usageLimit ? coolingScope(bare(failedModel)) : '';
        const scopes = currentCooling(cooling.get(selected), at);
        const previous = scopes[scope] ?? 0;
        delete scopes[scope];
        scopes[scope] = Math.max(previous, until);
        cooling.set(selected, Object.fromEntries(Object.entries(scopes).slice(-PROVIDER_GROUP_COOLING_SCOPE_CAP)));
        if (decision.cause === 'auth') authCooling.set(selected, Math.max(authCooling.get(selected) ?? 0, until));
        save(selected, scope, scopes[scope]!);
        changed(request.ref.providerId);
        return true;
      },
    };
    if (request.control) return handle;
    for (const key of request.keys) dropPendingStart(key);
    running.set(selected, active);
    active.add(token);
    try {
      changed(request.ref.providerId);
    } catch (error) {
      handle.release();
      throw error;
    }
    return handle;
  }

  const acquire = async (providerId: string, model: string, keys: string[], control: boolean, options: AcquireOptions, check: Check): Promise<MixedAccountLease> => {
    check();
    const request = prepare(providerId, model, keys, options, control);
    const facts = await readFacts(request, check, true);
    const { selected, pinned, step } = plan(request, facts).pick();
    check();
    live();
    if (control || options.probe) return lease({ ...request, control: true }, selected, pinned, check);
    lastPicked.set(request.selectionProvider, selected);
    if (step?.pickedKey === selected) weights.set(request.selectionProvider, applyRouteWeightStep(weights.get(request.selectionProvider), step));
    return lease(request, selected, pinned, check);
  };

  const canSwitchAccount = async (providerId: string, hostSessionId: string, model: string, check: Check, reservePercent?: number): Promise<boolean> => {
    try {
      live();
      check();
      const ref = resolveSubscriptionPoolProvider(providerId);
      if (!ref || ref.kind !== kind) return false;
      const pool = readPool(kind);
      if (!pool || (pool.disconnected === true && ref.providerId === kind)) return false;
      const key = `task:${hostSessionId}`;
      const readBound = () => readAccountBinding(key, kind)?.accountId ?? pinnedOwnAccount(ref);
      const boundId = readBound();
      if (!boundId) return false;
      const destination = accountProviderId(kind, boundId);
      if (destination !== ref.providerId) return false;
      const request = prepare(providerId, model, [key], {
        includeApiKeys: true,
        agent: kind === 'anthropic' ? 'claude-code' : model.startsWith('chatgpt/') ? 'pi' : 'codex',
        remote: true,
        ownComputer: false,
        resuming: false,
        exclude: new Set([boundId]),
        ...(reservePercent ? { reservePercent } : {}),
      });
      const admits = () => accountProviderId(kind, boundId) === destination
        && (kind !== 'openai' || !apiKeyPoolMembers(destination).length || apiKeyPoolAllowsAutoSwitch(destination))
        && routeAdmits(request, destination, model) && routeAdmits(request, request.ref.providerId, model);
      if (!admits()) return false;
      const facts = await readFacts(request, () => { live(); check(); });
      live();
      check();
      if (readBound() !== boundId || !admits()) return false;
      return plan(request, facts).pick().selected !== boundId;
    } catch {
      return false;
    }
  };

  return {
    acquire,
    canSwitchAccount,
    readSubscriptionPoolScheduling: (async (providerId, model, options = {}) => {
      live();
      if (options.capability || resolveSubscriptionPoolProvider(providerId)?.kind !== kind || !readPool(kind)) return null;
      const request = { ...prepare(providerId, model, [], {
        includeApiKeys: true, agent: options.agent ?? (kind === 'anthropic' ? 'claude-code' : model.startsWith('chatgpt/') ? 'pi' : 'codex'),
        remote: options.remote === true, ownComputer: options.ownComputer === true, resuming: false, exclude: new Set(),
        ...(options.reservePercent ? { reservePercent: options.reservePercent } : {}),
      }), creditsFallback: options.excludeCreditsFallback !== true };
      const facts = await readFacts(request, live);
      return plan(request, facts).schedule();
    }) satisfies ProviderGroupRuntimePorts['readSubscriptionPoolScheduling'],
    clearCooling,
    hasOtherAccount,
    readSwitchReason(accountId: string, model: string | undefined, agent: AgentKind): 'unusable' | 'plan-exhausted' | null {
      if (!hasOtherAccount(accountId)) return null;
      const reason = blockReason({ model: model ?? '', agent }, { id: accountId }, known);
      return reason && kind === 'anthropic' ? 'unusable' : reason;
    },
    memoryCooling(provider: SubscriptionProvider, accountId: string): ProviderGroupCooling | undefined {
      if (provider !== kind || closed || activeOwnerScopeKey() !== owner) return undefined;
      syncEpoch();
      const scopes = currentCooling(cooling.get(accountId), now());
      return Object.keys(scopes).length ? scopes : undefined;
    },
    load(accountId: string): number {
      return runningOf(accountId);
    },
    close(): Promise<void> {
      closing ??= shut();
      return closing;
    },
  };
}
