import { createHash } from 'node:crypto';
import { providerGroupCodexUsageSnapshot, type providerGroupMemberUsageState } from '../../../../../desktop/src/main/provider-group/usage.js';
import { claudeUsageNearReserve, NEAR_RESERVE_USAGE_TTL_MS, poolQuotaCurrent } from '../../../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { SUBSCRIPTION_USAGE_TTL_MS } from '../../../../../desktop/src/main/subscription-accounts/usageView.js';
import { subscriptionUsageFingerprint } from '../../../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { hasLiveClaudeQuotaWindow, mergeClaudeSubscriptionUsageSnapshot,
  type ClaudeSubscriptionUsageSnapshot } from '../../../../../desktop/src/shared/claudeSubscriptionUsage.js';
import type { SubscriptionAccountConfig, SubscriptionPoolConfig,
  SubscriptionProvider } from '../../../../../desktop/src/shared/subscriptionAccounts.js';

type Check = () => void;
export type SubscriptionAccountUsageInput = Parameters<typeof providerGroupMemberUsageState>[0];

export const SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS = 30_000;
export const SUBSCRIPTION_ACCOUNT_FACTS_FAILURE_TTL_MS = 3_000;
export const SUBSCRIPTION_ACCOUNT_FACTS_UNREACHABLE_MAX_MS = 60_000;
export const SUBSCRIPTION_ACCOUNT_REJECTED_CREDENTIALS_CAP = 8;

export interface HostSubscriptionAccountFacts {
  authenticated: boolean;
  unavailable?: boolean;
  signingIn?: boolean;
  accountKey?: string;
  identity?: string;
  usage?: SubscriptionAccountUsageInput;
  models?: readonly string[];
}

export interface SubscriptionAccountAuthRead {
  authenticated: boolean;
  identity?: string;
  accountKey?: string;
  longLivedToken?: boolean;
  credential?: string;
  plan?: string;
}

export type SubscriptionAccountChangeReason = 'login' | 'logout' | 'account-switch' | 'quota-reset' | 'token-invalidated';

export interface SubscriptionAccountChange {
  provider: SubscriptionProvider;
  accountId: string | null;
  reason: SubscriptionAccountChangeReason;
}

export interface SubscriptionAccountFactsReaders {
  pool(provider: SubscriptionProvider): SubscriptionPoolConfig | null;
  defaultBound(provider: SubscriptionProvider): boolean;
  signingIn(provider: SubscriptionProvider, accountId: string): boolean;
  readAuth(provider: SubscriptionProvider, accountId: string, options: { force: boolean }): Promise<SubscriptionAccountAuthRead>;
  readUsage(provider: SubscriptionProvider, accountId: string): Promise<SubscriptionAccountUsageInput | undefined>;
  savedUsage?(provider: SubscriptionProvider, accountId: string): Promise<readonly (Record<string, unknown> | null)[]>;
  readModels(accountId: string, accountKey: string): Promise<readonly string[] | undefined>;
  unreachable(error: unknown): boolean;
}

export interface SubscriptionAccountFactsOwner {
  owner(): string;
  held(): boolean;
  holdGeneration(): number;
  now?(): number;
}

export interface SubscriptionAccountFactsOptions { cacheOnly?: boolean; fresh?: boolean; reservePercent?: number }

export interface HostSubscriptionAccountFactsSource {
  facts(
    provider: SubscriptionProvider,
    accountId: string,
    check: Check,
    options?: SubscriptionAccountFactsOptions,
  ): Promise<HostSubscriptionAccountFacts | null>;
  known(provider: SubscriptionProvider, accountId: string): HostSubscriptionAccountFacts | null;
  credentialOf?(provider: SubscriptionProvider, accountId: string): string | undefined;
  invalidate(provider: SubscriptionProvider, accountId: string | null, reason: Exclude<SubscriptionAccountChangeReason, 'token-invalidated'>): void;
  rejectCredential(provider: SubscriptionProvider, accountId: string, failure: { owner: string; token?: string; credential?: string }): void;
  onAccountChange(listener: (change: SubscriptionAccountChange) => void): () => void;
  close(): void;
}

type Settled = Omit<HostSubscriptionAccountFacts, 'signingIn' | 'usage' | 'models' | 'unavailable'>;

interface Stamp { owner: string; hold: number; epoch: number; account: number }

interface Flight { stamp: Stamp; cacheOnly: boolean; reservePercent: number; willRead: boolean; promise: Promise<Entry | null> }

interface Entry {
  facts: Omit<HostSubscriptionAccountFacts, 'signingIn'>;
  at: number;
  ttl: number;
  retryDelayMs?: number;
  usageAt?: number;
  usageTriedAt?: number;
  usageRetryAt?: number;
  usageSkipped?: boolean;
  credential?: string;
  plan?: string;
  stamp: Stamp;
}

export const subscriptionCredentialFingerprint = (token: string) => createHash('sha256').update(token).digest('hex');

const usageTtl = (provider: SubscriptionProvider, usage: SubscriptionAccountUsageInput | undefined, reservePercent: number, now: number) =>
  reservePercent > 0 && (provider === 'openai' || (usage && claudeUsageNearReserve(usage, reservePercent, now)))
    ? NEAR_RESERVE_USAGE_TTL_MS : SUBSCRIPTION_USAGE_TTL_MS;

function withSaved(provider: SubscriptionProvider, { facts, usageAt }: Entry, saved: Record<string, unknown> | null): Entry['facts'] {
  const mark = saved?.accountFingerprint;
  if (!saved || !facts.authenticated || !(typeof saved.updatedAt === 'number' && saved.updatedAt > (usageAt ?? 0))
    || (mark === undefined ? usageAt === undefined : mark !== subscriptionUsageFingerprint(provider, facts))) return facts;
  if (provider === 'anthropic') return { ...facts, usage: { claudeUsage:
    mergeClaudeSubscriptionUsageSnapshot(facts.usage?.claudeUsage ?? null, saved as unknown as ClaudeSubscriptionUsageSnapshot) } };
  const kept = facts.usage?.codexUsage;
  const newer = Object.entries(providerGroupCodexUsageSnapshot(saved)?.appServerBuckets ?? {})
    .filter(([id, bucket]) => (bucket.updatedAt ?? 0) > (kept?.appServerBuckets?.[id]?.updatedAt ?? 0));
  return { ...facts, usage: { ...facts.usage, codexUsage: { webSnapshot: null, ...kept, appServerBuckets: { ...kept?.appServerBuckets, ...Object.fromEntries(newer) } } } };
}

const sameIdentity = (left: string | undefined, right: string) => left?.trim().toLowerCase() === right.toLowerCase();

export function settleSubscriptionAccountAuth(
  provider: SubscriptionProvider,
  account: SubscriptionAccountConfig | undefined,
  read: SubscriptionAccountAuthRead,
): Settled {
  const linked = account?.linkedLogin;
  const expected = linked?.identity ?? (provider === 'anthropic' ? account?.reloginIdentity : undefined);
  let identity = read.identity?.trim() || undefined;
  let authenticated = read.authenticated;
  if (provider === 'anthropic' && authenticated && read.longLivedToken && !identity)
    identity = account?.reloginIdentity ?? account?.lastConfirmedIdentity;
  if (expected && (!authenticated || !sameIdentity(identity, expected))) return { authenticated: false, identity: expected };
  if (provider === 'anthropic') {
    if (!authenticated && !identity && account?.lastConfirmedIdentity) identity = account.lastConfirmedIdentity;
    if (authenticated && read.longLivedToken && account?.longLivedToken?.verification === 'mismatch') authenticated = false;
  }
  const accountKey = provider === 'openai' && authenticated && identity ? read.accountKey : undefined;
  if (linked?.accountKey && authenticated && accountKey !== linked.accountKey) return { authenticated: false, identity: linked.identity };
  return { authenticated, ...(identity ? { identity } : {}), ...(accountKey ? { accountKey } : {}) };
}

export function settleSubscriptionAccountPlan(
  provider: SubscriptionProvider,
  account: SubscriptionAccountConfig | undefined,
  read: SubscriptionAccountAuthRead,
): string | undefined {
  if (provider === 'anthropic' && read.authenticated && read.longLivedToken && !read.identity?.trim())
    return read.plan ?? account?.longLivedToken?.plan;
  return read.plan;
}

function unavailableReader(): never {
  throwIpcError('PRECONDITION_FAILED', 'Subscription account facts are unavailable');
}

export function createHostSubscriptionAccountFacts(
  readers: SubscriptionAccountFactsReaders,
  scope: SubscriptionAccountFactsOwner,
): HostSubscriptionAccountFactsSource {
  const cache = new Map<string, Entry>();
  const flights = new Map<string, Flight>();
  const accounts = new Map<string, number>();
  const rejected = new Map<string, Set<string>>();
  const rejectedUntil = new Map<string, number>();
  const confirmed = new Map<string, string>();
  const usageRetried = new Map<string, number>();
  const listeners = new Set<(change: SubscriptionAccountChange) => void>();
  const now = () => scope.now?.() ?? Date.now();
  let closed = false;
  let epoch = 0;
  let seen = { owner: scope.owner(), hold: scope.holdGeneration() };
  const keyOf = (provider: SubscriptionProvider, accountId: string) => `${provider}:${accountId}`;

  const reset = () => { epoch++; cache.clear(); flights.clear(); usageRetried.clear(); };
  const sync = () => {
    const owner = scope.owner();
    const hold = scope.holdGeneration();
    if (owner !== seen.owner) { rejected.clear(); rejectedUntil.clear(); confirmed.clear(); }
    if (owner !== seen.owner || hold !== seen.hold) { reset(); seen = { owner, hold }; }
    return owner;
  };
  const live = () => {
    if (closed) unavailableReader();
    sync();
    if (scope.held()) { reset(); unavailableReader(); }
  };
  const stampOf = (key: string): Stamp => ({ owner: seen.owner, hold: seen.hold, epoch, account: accounts.get(key) ?? 0 });
  const current = (key: string, stamp: Stamp) => !closed && !scope.held() && scope.owner() === stamp.owner
    && scope.holdGeneration() === stamp.hold && epoch === stamp.epoch && (accounts.get(key) ?? 0) === stamp.account;
  const emit = (change: SubscriptionAccountChange) => {
    for (const listener of [...listeners]) {
      try { listener(change); } catch { }
    }
  };

  const usageDue = (provider: SubscriptionProvider, { facts, usageTriedAt, usageRetryAt }: Entry, reservePercent: number) =>
    reservePercent > 0 && facts.authenticated && usageTriedAt !== undefined && !((usageRetryAt ?? 0) > now())
    && now() - usageTriedAt >= usageTtl(provider, facts.usage, reservePercent, now());

  async function read(
    provider: SubscriptionProvider,
    accountId: string,
    key: string,
    stamp: Stamp,
    cacheOnly: boolean,
    reservePercent: number,
    fresh: boolean,
  ): Promise<Entry | null> {
    const prev = cache.get(key);
    const account = readers.pool(provider)?.accounts.find(entry => entry.id === accountId);
    if (accountId !== 'default' && !account) return null;
    if (accountId === 'default' && !readers.defaultBound(provider))
      return { facts: { authenticated: false }, at: now(), ttl: SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, stamp };
    try {
      const expected = account?.linkedLogin?.identity ?? (provider === 'anthropic' ? account?.reloginIdentity : undefined);
      const raw = await readers.readAuth(provider, accountId, { force: !!expected });
      if (!current(key, stamp)) return null;
      let auth = settleSubscriptionAccountAuth(provider, account, raw);
      const plan = settleSubscriptionAccountPlan(provider, account, raw);
      const refused = rejected.get(key);
      const signedOut = { authenticated: false, ...(auth.identity ? { identity: auth.identity } : {}) };
      const windowEnd = rejectedUntil.get(key) ?? 0;
      const windowed = auth.authenticated && windowEnd > now();
      if (windowed) auth = signedOut;
      else if (provider === 'openai' && auth.authenticated && refused) {
        if (raw.credential === undefined) throw new Error('The rejected credential could not be read');
        if (refused.has(raw.credential)) auth = signedOut;
        else rejected.delete(key);
      }
      const same = !!prev && prev.facts.identity === auth.identity
        && (provider !== 'openai' || (!!auth.accountKey && prev.facts.accountKey === auth.accountKey));
      const known = same ? prev : undefined;
      let usage = known?.facts.usage;
      let usageAt = known?.usageAt;
      let usageTriedAt = known?.usageTriedAt;
      let usageRetryAt = known?.usageRetryAt;
      const reuse = !!known && ((usageRetryAt ?? 0) > now()
        || (!fresh && usageAt !== undefined && now() - usageAt < usageTtl(provider, usage, reservePercent, now())));
      const usageSkipped = cacheOnly && auth.authenticated && !reuse;
      if (!cacheOnly && auth.authenticated && !reuse) {
        const value = await readers.readUsage(provider, accountId).catch(() => undefined);
        usageTriedAt = now();
        if (!current(key, stamp)) return null;
        if (value && !(provider === 'anthropic' && value.claudeUsage === null)) {
          usage = value;
          usageAt = now();
          usageRetryAt = undefined;
        } else if (provider === 'anthropic') {
          usageRetryAt = now() + SUBSCRIPTION_USAGE_TTL_MS;
          if (value && !(plan === known?.plan && hasLiveClaudeQuotaWindow(usage?.claudeUsage, now()))) {
            usage = undefined;
            usageAt = undefined;
          }
        }
      }
      let models = known?.facts.models;
      if (provider === 'openai' && auth.authenticated && auth.accountKey) {
        models = await readers.readModels(accountId, auth.accountKey).catch(() => undefined) ?? models;
        if (!current(key, stamp)) return null;
      }
      const facts = {
        ...auth,
        ...(auth.authenticated && usage ? { usage } : {}),
        ...(auth.authenticated && models ? { models } : {}),
      };
      const at = now();
      return { facts, at, ttl: windowed ? Math.min(SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, windowEnd - at) : SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, stamp,
        ...(auth.authenticated && raw.credential ? { credential: raw.credential } : {}),
        ...(auth.authenticated && plan ? { plan } : {}),
        ...(auth.authenticated && usageAt !== undefined ? { usageAt } : {}),
        ...(auth.authenticated && usageTriedAt !== undefined ? { usageTriedAt } : {}),
        ...(auth.authenticated && usageRetryAt !== undefined ? { usageRetryAt } : {}),
        ...(usageSkipped ? { usageSkipped: true } : {}) };
    } catch (error) {
      if (!current(key, stamp)) return null;
      const identity = (provider === 'anthropic' ? account?.reloginIdentity ?? account?.lastConfirmedIdentity : undefined)
        ?? (prev && (prev.facts.authenticated || prev.facts.unavailable) ? prev.facts.identity : undefined);
      const retryDelayMs = provider === 'openai' && readers.unreachable(error)
        ? Math.min(SUBSCRIPTION_ACCOUNT_FACTS_UNREACHABLE_MAX_MS,
          prev?.retryDelayMs ? 2 * prev.retryDelayMs : SUBSCRIPTION_ACCOUNT_FACTS_FAILURE_TTL_MS)
        : undefined;
      return {
        facts: { authenticated: false, unavailable: true, ...(identity ? { identity } : {}) },
        at: now(), ttl: retryDelayMs ?? SUBSCRIPTION_ACCOUNT_FACTS_FAILURE_TTL_MS, stamp,
        ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
      };
    }
  }

  function settle(provider: SubscriptionProvider, accountId: string, key: string, entry: Entry): void {
    cache.set(key, entry);
    const mark = entry.facts.authenticated
      ? provider === 'openai' ? entry.facts.accountKey : entry.facts.identity?.trim().toLowerCase() || undefined
      : undefined;
    if (!mark) return;
    const last = confirmed.get(key);
    confirmed.set(key, mark);
    if (last !== undefined && last !== mark) emit({ provider, accountId, reason: 'account-switch' });
  }

  function flight(
    provider: SubscriptionProvider,
    accountId: string,
    key: string,
    { cacheOnly, fresh, reservePercent }: Required<SubscriptionAccountFactsOptions>,
  ): Flight {
    const pending = flights.get(key);
    const joinable = pending && current(key, pending.stamp) ? pending : undefined;
    if (joinable && (cacheOnly || !joinable.cacheOnly) && (!fresh || joinable.willRead) && joinable.reservePercent >= reservePercent) return joinable;
    const stamp = stampOf(key);
    const latest = async () => {
      const entry = joinable && await joinable.promise.catch(() => null);
      if (!fresh && entry && current(key, stamp) && (cacheOnly || !entry.usageSkipped) && !usageDue(provider, entry, reservePercent)) return entry;
      next.willRead = false;
      return joinable && !current(key, stamp) ? null : read(provider, accountId, key, stamp, cacheOnly, reservePercent, fresh);
    };
    const next: Flight = { stamp, cacheOnly, reservePercent, willRead: fresh && !!joinable, promise: Promise.resolve(null) };
    const promise = next.promise = latest().then(entry => {
      if (entry && current(key, stamp)) settle(provider, accountId, key, entry);
      return entry;
    });
    flights.set(key, next);
    void promise.finally(() => { if (flights.get(key) === next) flights.delete(key); }).catch(() => {});
    return next;
  }

  const withSigningIn = (provider: SubscriptionProvider, accountId: string, facts: Omit<HostSubscriptionAccountFacts, 'signingIn'>) =>
    readers.signingIn(provider, accountId) ? { ...facts, signingIn: true } : { ...facts };

  const readFacts: HostSubscriptionAccountFactsSource['facts'] =
    async (provider, accountId, check, { cacheOnly = false, fresh = false, reservePercent = 0 } = {}) => {
      check();
      live();
      const key = keyOf(provider, accountId);
      const saved = reservePercent > 0 ? await readers.savedUsage?.(provider, accountId).catch(() => []) ?? [] : [];
      check();
      live();
      const answer = (entry: Entry) => withSigningIn(provider, accountId,
        saved.reduce<Entry['facts']>((facts, record) => withSaved(provider, { ...entry, facts }, record), entry.facts));
      if (accountId === 'default' && !readers.defaultBound(provider)) return withSigningIn(provider, accountId, { authenticated: false });
      if (readers.signingIn(provider, accountId)) {
        const cached = cache.get(key);
        return { ...(cached && current(key, cached.stamp) ? cached.facts : { authenticated: false }), signingIn: true };
      }
      const cached = cache.get(key);
      if (!fresh && cached && current(key, cached.stamp) && now() - cached.at < cached.ttl && (cacheOnly || !cached.usageSkipped)
        && !usageDue(provider, cached, reservePercent)) return answer(cached);
      for (let attempt = 0; attempt < 2; attempt++) {
        const { stamp, promise } = flight(provider, accountId, key, { cacheOnly, fresh, reservePercent });
        const entry = await promise;
        check();
        live();
        if (current(key, stamp)) return entry ? answer(entry) : null;
      }
      return { authenticated: false, unavailable: true };
    };

  return {
    async facts(provider, accountId, check, options = {}) {
      const info = await readFacts(provider, accountId, check, options);
      if (provider !== 'openai' || !options.reservePercent || options.cacheOnly || options.fresh
        || !info?.authenticated || info.signingIn || poolQuotaCurrent(provider, info.usage, now())) return info;
      const key = keyOf(provider, accountId);
      if (now() - (usageRetried.get(key) ?? -Infinity) < SUBSCRIPTION_ACCOUNT_FACTS_FAILURE_TTL_MS) return info;
      const retried = await readFacts(provider, accountId, check, { ...options, fresh: true });
      usageRetried.set(key, now());
      return retried;
    },
    known(provider, accountId) {
      if (closed || scope.held() || scope.owner() !== seen.owner || scope.holdGeneration() !== seen.hold) return null;
      if (accountId === 'default' && !readers.defaultBound(provider)) return withSigningIn(provider, accountId, { authenticated: false });
      const key = keyOf(provider, accountId);
      const cached = cache.get(key);
      if (cached && current(key, cached.stamp)) return withSigningIn(provider, accountId, cached.facts);
      return readers.signingIn(provider, accountId) ? { authenticated: false, signingIn: true } : null;
    },
    credentialOf(provider, accountId) {
      const key = keyOf(provider, accountId);
      const cached = cache.get(key);
      return cached && current(key, cached.stamp) && cached.facts.authenticated ? cached.credential : undefined;
    },
    invalidate(provider, accountId, reason) {
      if (closed) return;
      const prefix = `${provider}:`;
      const keys = accountId !== null ? [keyOf(provider, accountId)]
        : [...new Set([...cache.keys(), ...flights.keys(), ...accounts.keys()])].filter(key => key.startsWith(prefix));
      for (const key of keys) {
        accounts.set(key, (accounts.get(key) ?? 0) + 1);
        cache.delete(key);
        flights.delete(key);
        if (reason === 'login') rejectedUntil.delete(key);
      }
      if (accountId === null) epoch++;
      emit({ provider, accountId, reason });
    },
    rejectCredential(provider, accountId, { owner, token, credential: given }) {
      if (closed || sync() !== owner) return;
      const key = keyOf(provider, accountId);
      const cached = cache.get(key);
      const live = cached && current(key, cached.stamp) ? cached : undefined;
      const credential = token !== undefined ? subscriptionCredentialFingerprint(token) : given ?? live?.credential;
      if (provider === 'openai' && credential) rejected.set(key, new Set([...(rejected.get(key) ?? []), credential].slice(-SUBSCRIPTION_ACCOUNT_REJECTED_CREDENTIALS_CAP)));
      else rejectedUntil.set(key, now() + SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS);
      accounts.set(key, (accounts.get(key) ?? 0) + 1);
      flights.delete(key);
      if (live && (credential === undefined || live.credential === undefined || live.credential === credential)) {
        cache.set(key, { facts: { authenticated: false, ...(live.facts.identity ? { identity: live.facts.identity } : {}) },
          at: now(), ttl: provider === 'openai' && credential ? 0 : SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, stamp: stampOf(key), ...(live.credential ? { credential: live.credential } : {}) });
      } else cache.delete(key);
      emit({ provider, accountId, reason: 'token-invalidated' });
    },
    onAccountChange(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close() {
      closed = true;
      reset();
      rejected.clear();
      rejectedUntil.clear();
      confirmed.clear();
      listeners.clear();
    },
  };
}
