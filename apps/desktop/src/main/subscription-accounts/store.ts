import { runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import { taskAccountRestore, type OnTaskAccountReplaced } from '../model-groups/taskAccountRestore.js';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { isDeepStrictEqual } from 'node:util';
import { createOverrideSettingsFile, OverrideSettingsError } from '../maker-host/override-settings-file.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import {
  DEFAULT_SUBSCRIPTION_ACCOUNT,
  MAX_SUBSCRIPTION_ACCOUNTS,
  type SubscriptionLongLivedTokenRecord,
  type LinkedLogin,
  type SubscriptionPoolConfig,
  type SubscriptionProvider,
} from '../../shared/subscriptionAccounts.js';
import { accountReserveSetting } from '../../shared/accountReserve.js';
import { DEFAULT_ROUTE_STRATEGY, routeStrategyOf } from '../../shared/routeStrategy.js';
import { legacyCodexAccountHome } from '../maker-host/codex-account-path.js';
import { profileHandoverEpoch } from '../profileHandoverEpoch.js';
import { getUserDataDir } from '../userDataPath.js';

const legacyProviderIdValid = (id: string) => id !== 'openai' && /^[a-z0-9_-]{1,40}$/.test(id);

export const accountIdValid = (id: unknown): id is string =>
  typeof id === 'string' && (id === 'default' || /^cindy-[a-f0-9]{12}-[a-f0-9-]{36}$/.test(id));
function normalizeLegacyAccounts(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  return Object.fromEntries(Object.entries(raw).filter(([providerId, accountId]) => {
    if (!legacyProviderIdValid(providerId) || !accountIdValid(accountId) || accountId === 'default' || seen.has(accountId)) return false;
    seen.add(accountId);
    return true;
  }).slice(0, 512));
}
const shortText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() && value.length <= 64 ? value.trim() : undefined;
function normalizeLongLivedToken(raw: unknown): SubscriptionLongLivedTokenRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const plan = shortText(value.plan);
  const planTier = shortText(value.planTier);
  const planDisplayName = shortText(value.planDisplayName);
  return {
    ...(typeof value.mintedAt === 'number' && Number.isSafeInteger(value.mintedAt) && value.mintedAt > 0
      ? { mintedAt: value.mintedAt } : {}),
    ...(value.verification === 'verified' || value.verification === 'mismatch' ? { verification: value.verification } : {}),
    ...(plan ? { plan } : {}),
    ...(planTier ? { planTier } : {}),
    ...(planDisplayName ? { planDisplayName } : {}),
  };
}
export const defaultPool = (): SubscriptionPoolConfig => ({
  strategy: DEFAULT_ROUTE_STRATEGY,
  accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT }],
});
interface PoolFile {
  pools: Partial<Record<SubscriptionProvider, SubscriptionPoolConfig>>;
  bindings: Record<string, {
    providerId: SubscriptionProvider;
    accountId: string;
    via?: string;
  }>;
}
export function normalizePoolFile(raw: unknown): PoolFile {
  const value = raw as Partial<PoolFile> | null;
  const pools: PoolFile['pools'] = {};
  for (const provider of ['anthropic', 'openai'] as const) {
    const pool = value?.pools?.[provider];
    if (!pool || !Array.isArray(pool.accounts)) continue;
    const seen = new Set<string>();
    const legacyAccounts = provider === 'openai' ? normalizeLegacyAccounts(pool.legacyCodexAccounts) : undefined;
    pools[provider] = {
      ...(pool.disconnected === true ? { disconnected: true } : {}),
      ...(provider === 'openai' && pool.legacyCodexDefault === true
        ? { legacyCodexDefault: true }
        : {}),
      ...(legacyAccounts ? { legacyCodexAccounts: legacyAccounts } : {}),
      ...(provider === 'anthropic' && pool.removedClaudeHistoryDirectories ? {
        removedClaudeHistoryDirectories: Object.fromEntries(Object.entries(pool.removedClaudeHistoryDirectories)
          .filter(([id, dir]) => accountIdValid(id) && id !== 'default' && typeof dir === 'string' && path.isAbsolute(dir))),
      } : {}),
      ...(Array.isArray(pool.dismissedLogins) ? { dismissedLogins: pool.dismissedLogins.filter(
        key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key),
      ) } : {}),
      strategy: routeStrategyOf(pool.strategy),
      accounts: pool.accounts
        .filter((a) => a && accountIdValid(a.id) && !seen.has(a.id) && seen.add(a.id))
        .slice(0, MAX_SUBSCRIPTION_ACCOUNTS)
        .map((a) => ({
          id: a.id,
          ...(a.id !== 'default' && a.linkedLogin && typeof a.linkedLogin.directory === 'string'
            && path.isAbsolute(a.linkedLogin.directory) && typeof a.linkedLogin.identity === 'string'
            && a.linkedLogin.identity.trim() && (provider === 'anthropic' || /^[a-f0-9]{64}$/.test(a.linkedLogin.accountKey ?? ''))
            ? { linkedLogin: { directory: a.linkedLogin.directory, identity: a.linkedLogin.identity,
              ...(provider === 'openai' ? { accountKey: a.linkedLogin.accountKey } : {}) } } : {}),
          ...(provider === 'anthropic' && typeof a.lastConfirmedIdentity === 'string' && a.lastConfirmedIdentity.trim()
            && a.lastConfirmedIdentity.length <= 320
            ? { lastConfirmedIdentity: a.lastConfirmedIdentity.trim() } : {}),
          ...(provider === 'anthropic' && typeof a.reloginIdentity === 'string' && a.reloginIdentity.trim()
            && a.reloginIdentity.length <= 320
            ? { reloginIdentity: a.reloginIdentity.trim() } : {}),
          ...(provider === 'anthropic' && normalizeLongLivedToken(a.longLivedToken)
            ? { longLivedToken: normalizeLongLivedToken(a.longLivedToken) } : {}),
          paused: a.paused === true,
          limit: Number.isInteger(a.limit) && a.limit >= 1 && a.limit <= 16 ? a.limit : 4,
          ...(a.limitSet === true ? { limitSet: true as const } : {}),
          weight: Number.isInteger(a.weight) && a.weight >= 1 && a.weight <= 100 ? a.weight : 1,
          ...accountReserveSetting(a),
        })),
    };
  }
  const bindings: PoolFile['bindings'] = {};
  for (const [key, binding] of Object.entries(value?.bindings ?? {})) {
    if (
      key.length <= 256 &&
      binding &&
      (binding.providerId === 'anthropic' || binding.providerId === 'openai') &&
      accountIdValid(binding.accountId)
    )
      bindings[key] = binding;
  }
  return { pools, bindings };
}
const store = createOverrideSettingsFile<PoolFile>({
  filePath: () => ownerScopedUserDataPath('subscription-accounts.json'),
  scopeKey: () => activeOwnerScopeKey() + profileHandoverEpoch(),
  defaults: { pools: {}, bindings: {} },
  normalize: normalizePoolFile,
  log: desktopMakerLogger,
  label: 'subscription-accounts',
  maxBytes: 8 * 1024 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});

function updateAtomically(...args: Parameters<typeof store.updateAtomic>) {
  return runDesktopProviderWork(() => store.updateAtomic(...args));
}

export const accountOwnerPrefix = () => {
  const owner = getActiveAppSession().dataOwnerId;
  if (!owner) throw new Error('An active owner is required');
  return createHash('sha256').update(owner).digest('hex').slice(0, 12);
};
export function accountDirectory(provider: SubscriptionProvider, id: string, purpose: 'execution' | 'history' = 'execution'): string {
  if (!accountIdValid(id) || (id !== 'default' && !id.startsWith(`cindy-${accountOwnerPrefix()}-`)))
    throw new Error('Subscription account is unavailable');
  const pool = id === 'default' ? undefined : readPool(provider);
  const linked = pool?.accounts.find(account => account.id === id)?.linkedLogin;
  if (linked) return linked.directory;
  if (purpose === 'history' && provider === 'anthropic') {
    const removedDirectory = pool?.removedClaudeHistoryDirectories?.[id];
    if (removedDirectory) return removedDirectory;
  }
  const legacy = provider === 'openai' ? readLegacyCodexProviderId(id) : undefined;
  if (legacy) return legacyCodexAccountHome(getUserDataDir(), getActiveAppSession().dataOwnerId, legacy);
  return path.join(
    homedir(),
    `.${provider === 'anthropic' ? 'claude' : 'codex'}${id === 'default' ? '' : `-${id}`}`,
  );
}
export const loginDirectoryKey = (directory: string) => createHash('sha256').update(directory).digest('hex');
export const loginIdentityKey = (login: LinkedLogin) =>
  createHash('sha256').update(JSON.stringify(['identity', login.accountKey ?? login.identity.toLowerCase()])).digest('hex');
export function readPool(provider: SubscriptionProvider): SubscriptionPoolConfig | null {
  store.invalidateIfChanged(60_000);
  return store.read().pools[provider] ?? null;
}
export function readOpenAiLegacyAccountsIfReadable(): Readonly<Record<string, string>> | null {
  store.invalidateIfChanged();
  if (store.isUnreadable()) return null;
  return store.read().pools.openai?.legacyCodexAccounts ?? {};
}
export function readLegacyCodexAccountId(providerId: string): string | undefined {
  const accountId = readPool('openai')?.legacyCodexAccounts?.[providerId];
  return typeof accountId === 'string' && accountId.startsWith(`cindy-${accountOwnerPrefix()}-`) ? accountId : undefined;
}
export function readLegacyCodexProviderId(accountId: string): string | undefined {
  return Object.entries(readPool('openai')?.legacyCodexAccounts ?? {})
    .find(([id, account]) => legacyProviderIdValid(id) && account === accountId)?.[0];
}

export async function migrateLegacyCodexAccounts(
  accounts: readonly { providerId: string; paused?: boolean }[],
  options: { preserveDefault: boolean; legacyDefault: boolean; isCurrent?: () => boolean },
): Promise<boolean> {
  const candidates = accounts.filter(account => legacyProviderIdValid(account.providerId));
  const existing = readPool('openai');
  if (existing && existing.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) return false;
  if (!candidates.some(account => !Object.hasOwn(existing?.legacyCodexAccounts ?? {}, account.providerId))) return false;
  const owner = activeOwnerScopeKey();
  const prefix = accountOwnerPrefix();
  let changed = false;
  await updateAtomically(({ value }) => {
    if (owner !== activeOwnerScopeKey() || options.isCurrent?.() === false)
      throw new Error('Subscription account owner changed');
    const current = value.pools.openai ?? {
      ...defaultPool(),
      accounts: options.preserveDefault ? defaultPool().accounts : [],
      ...(options.legacyDefault ? { legacyCodexDefault: true } : {}),
    };
    const aliases = Object.fromEntries(Object.entries(current.legacyCodexAccounts ?? {}));
    const next = [...current.accounts];
    for (const candidate of candidates) {
      if (Object.hasOwn(aliases, candidate.providerId) || next.length >= MAX_SUBSCRIPTION_ACCOUNTS || Object.keys(aliases).length >= 512) continue;
      const id = `cindy-${prefix}-${randomUUID()}`;
      Object.defineProperty(aliases, candidate.providerId, { value: id, enumerable: true, configurable: true });
      next.push({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id, paused: candidate.paused === true });
      changed = true;
    }
    return { pools: { ...value.pools, openai: { ...current, accounts: next, legacyCodexAccounts: aliases } } };
  });
  return changed;
}
export async function updatePool(
  provider: SubscriptionProvider,
  edit: (value: SubscriptionPoolConfig) => SubscriptionPoolConfig,
): Promise<void> {
  await updateAtomically(({ value }) => {
    const previous = value.pools[provider] ?? defaultPool();
    const next = edit(previous);
    const retained = new Set(next.accounts.map(account => account.id));
    const removed = previous.accounts.flatMap(account => account.linkedLogin && !retained.has(account.id)
      ? [{ id: account.id, login: account.linkedLogin }] : []);
    if (!removed.length) return { pools: { ...value.pools, [provider]: next } };
    const dismissed = removed.flatMap(({ login }) => [loginDirectoryKey(login.directory), loginIdentityKey(login)]);
    const updated = { ...next, dismissedLogins: [...new Set([...(next.dismissedLogins ?? []), ...dismissed])] };
    if (provider === 'anthropic') {
      updated.removedClaudeHistoryDirectories = { ...previous.removedClaudeHistoryDirectories };
      for (const { id, login } of removed) updated.removedClaudeHistoryDirectories[id] = login.directory;
    }
    return { pools: { ...value.pools, [provider]: updated } };
  });
}
export function readAccountBinding(key: string, provider: SubscriptionProvider) {
  const bindings = store.read().bindings;
  const binding = bindings[`${provider}:${key}`] ?? bindings[key];
  return binding?.providerId === provider ? binding : undefined;
}
let boundAccountIndex: { bindings: PoolFile['bindings']; providers: Map<string, ReadonlySet<string>>;
  kinds: Map<SubscriptionProvider, Set<string>> } | undefined;
function boundAccounts() {
  const bindings = store.read().bindings;
  if (boundAccountIndex?.bindings !== bindings) {
    const providers = new Map<string, Set<string>>();
    const kinds = new Map<SubscriptionProvider, Set<string>>();
    for (const binding of Object.values(bindings)) {
      const all = kinds.get(binding.providerId) ?? new Set<string>();
      all.add(binding.accountId);
      kinds.set(binding.providerId, all);
      const key = `${binding.providerId}:${binding.via ?? binding.providerId}`;
      const accounts = providers.get(key) ?? new Set<string>();
      accounts.add(binding.accountId);
      providers.set(key, accounts);
    }
    boundAccountIndex = { bindings, providers, kinds };
  }
  return boundAccountIndex;
}
export function readProviderBoundAccountIds(provider: SubscriptionProvider, providerId: string): ReadonlySet<string> {
  return boundAccounts().providers.get(`${provider}:${providerId}`) ?? new Set();
}
export function readBoundSubscriptionAccountIds(provider: SubscriptionProvider): ReadonlySet<string> {
  return boundAccounts().kinds.get(provider) ?? new Set();
}
export function readBoundClaudeConfigDir(sdkSessionId: string): string | undefined {
  const binding = readAccountBinding(`native:${sdkSessionId}`, 'anthropic');
  return binding && binding.accountId !== 'default'
    ? accountDirectory('anthropic', binding.accountId, 'history')
    : undefined;
}
const routedChanges = new Map<string, symbol>();

function invalidateRoutedChange(key: string) {
  if (key.startsWith('task:')) routedChanges.delete(key);
}

export async function replaceTaskAccountBinding(
  sessionId: string,
  target: { providerId: SubscriptionProvider; accountId: string; via?: string } | undefined,
  assertCurrent: () => void,
): Promise<() => Promise<void>> {
  const task = `task:${sessionId}`;
  const keys = [task, `openai:${task}`, `anthropic:${task}`];
  const select = (bindings: PoolFile['bindings']) =>
    Object.fromEntries(keys.filter(key => Object.hasOwn(bindings, key)).map(key => [key, bindings[key]]));
  const owner = activeOwnerScopeKey();
  const check = () => {
    assertCurrent();
    if (owner !== activeOwnerScopeKey()) throw new OverrideSettingsError('SCOPE_CHANGED');
  };
  check();
  store.invalidateIfChanged();
  const previous = structuredClone(select(store.read().bindings));
  const next = target ? { ...target } : undefined;
  const nextKey = next && `${next.providerId}:${task}`;
  if (next && (!accountIdValid(next.accountId) || !nextKey || nextKey.length > 256 || !keys.includes(nextKey))) {
    throw new OverrideSettingsError('UNREADABLE');
  }
  const ticket = Symbol();
  const published = await updateAtomically(({ value }) => {
    check();
    if (!isDeepStrictEqual(select(value.bindings), previous)) throw new OverrideSettingsError('CONFLICT');
    invalidateRoutedChange(task);
    if (!next && !Object.keys(previous).length) return null;
    const bindings = { ...value.bindings };
    for (const key of keys) delete bindings[key];
    if (next && nextKey) bindings[nextKey] = next;
    routedChanges.set(task, ticket);
    if (routedChanges.size > 4096) routedChanges.delete(routedChanges.keys().next().value!);
    return { bindings };
  }, { assertWritable: check });
  let restored = !next && !Object.keys(previous).length;
  return async () => {
    if (restored) return;
    await updateAtomically(({ value, isCustomized }) => {
      check();
      if (restored) return null;
      const replacedDeletion = !next && value.bindings !== published.bindings &&
        (isCustomized || Object.keys(published.bindings).length !== 0);
      if (replacedDeletion || routedChanges.get(task) !== ticket ||
          keys.some(key => value.bindings[key] !== published.bindings[key])) throw new OverrideSettingsError('CONFLICT');
      const bindings = { ...value.bindings };
      for (const key of keys) delete bindings[key];
      return { bindings: { ...bindings, ...previous } };
    }, { assertWritable: check });
    restored = true;
    if (routedChanges.get(task) === ticket) routedChanges.delete(task);
  };
}
export async function writeAccountBindings(
  keys: string[],
  providerId: SubscriptionProvider,
  accountId: string,
  via?: string,
  assertCurrent?: () => void,
  onReplaced?: OnTaskAccountReplaced,
): Promise<void> {
  const through = via && via !== providerId ? { via } : {};
  let restore: (() => Promise<void>) | undefined;
  await updateAtomically(({ value }) => {
    assertCurrent?.();
    keys.forEach(invalidateRoutedChange);
    if (onReplaced && keys.length === 1) {
      restore = taskAccountRestore(store, value.bindings, `${providerId}:${keys[0]}`, accountId, through.via, assertCurrent);
    }
    return {
      bindings: {
        ...value.bindings,
        ...Object.fromEntries(
          keys.filter(Boolean).map((key) => [`${providerId}:${key}`, { providerId, accountId, ...through }]),
        ),
      },
    };
  }, { assertWritable: assertCurrent });
  if (restore) onReplaced?.(restore);
}

export async function deleteAccountBindings(
  keys: string[],
  providerId: SubscriptionProvider,
  assertCurrent?: () => void,
): Promise<void> {
  await updateAtomically(({ value }) => {
    assertCurrent?.();
    const bindings = { ...value.bindings };
    let changed = false;
    for (const key of keys.filter(Boolean)) {
      invalidateRoutedChange(key);
      const scoped = `${providerId}:${key}`;
      if (Object.hasOwn(bindings, scoped)) {
        delete bindings[scoped];
        changed = true;
      }
      if (Object.hasOwn(bindings, key) && bindings[key]?.providerId === providerId) {
        delete bindings[key];
        changed = true;
      }
    }
    return changed ? { bindings } : null;
  }, { assertWritable: assertCurrent });
}
