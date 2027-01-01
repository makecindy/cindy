import { runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import { createHash } from 'node:crypto';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { profileHandoverEpoch } from '../profileHandoverEpoch.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { stageProviderOrderClear } from '../maker-host/provider-order-store.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { isGeneratedSubscriptionProviderName } from '../../shared/subscriptionProviderName.js';
import { knownRouteStrategy, type RouteStrategy } from '../../shared/routeStrategy.js';
import { apiKeyMemberForConnection, apiKeyPoolMember, apiKeyPoolMembers, detachApiKeyMembersOfRemovedProviders } from './apiKeyMembers.js';
import {
  accountIdValid,
  readLegacyCodexAccountId,
  readOpenAiLegacyAccountsIfReadable,
  readPool,
  updatePool,
} from './store.js';

const PROVIDER_ID = /^[a-z0-9_-]{1,40}$/;
const CREATED_PROVIDER_ID = /^(openai|anthropic)-sub-[a-f0-9]{8}$/;
const MAX_PLACEMENTS = 1024;
const MAX_PROVIDER_NAME = 64;
const PLACEMENT_CACHE_MS = 60_000;
const UPGRADE_SPLIT_ID_ATTEMPTS = 16;

export interface CreatedSubscriptionProvider {
  kind: SubscriptionProvider;
  name: string;
  account: string;
}

interface PlacementFile {
  accounts: Record<string, string>;
  providers: Record<string, CreatedSubscriptionProvider>;
  strategies: Record<string, RouteStrategy>;
  accountNames?: Record<string, string>;
}

const keyOf = (kind: SubscriptionProvider, accountId: string) => `${kind}:${accountId}`;
const isKind = (value: unknown): value is SubscriptionProvider => value === 'openai' || value === 'anthropic';

export function normalizePlacementFile(raw: unknown): PlacementFile {
  const value = raw as Partial<PlacementFile> | null;
  const accounts: Record<string, string> = {};
  const providers: Record<string, CreatedSubscriptionProvider> = {};
  const entries = value?.accounts;
  if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
    for (const [key, providerId] of Object.entries(entries).slice(0, MAX_PLACEMENTS)) {
      const split = key.indexOf(':');
      const kind = key.slice(0, split);
      const accountId = key.slice(split + 1);
      if (isKind(kind) && accountIdValid(accountId)
        && typeof providerId === 'string' && PROVIDER_ID.test(providerId))
        accounts[key] = providerId;
    }
  }
  const created = value?.providers;
  if (created && typeof created === 'object' && !Array.isArray(created)) {
    for (const [providerId, entry] of Object.entries(created).slice(0, MAX_PLACEMENTS)) {
      if (!CREATED_PROVIDER_ID.test(providerId) || !entry || typeof entry !== 'object') continue;
      const { kind, name, account } = entry as Partial<CreatedSubscriptionProvider>;
      if (!isKind(kind) || !providerId.startsWith(`${kind}-`) || typeof name !== 'string' || !name.trim()
        || !accountIdValid(account)) continue;
      providers[providerId] = { kind, name: name.trim().slice(0, MAX_PROVIDER_NAME), account };
    }
  }
  const strategies: Record<string, RouteStrategy> = {};
  const saved = value?.strategies;
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [providerId, strategy] of Object.entries(saved).slice(0, MAX_PLACEMENTS)) {
      const known = knownRouteStrategy(strategy);
      if (PROVIDER_ID.test(providerId) && !isKind(providerId) && known) strategies[providerId] = known;
    }
  }
  const accountNames: Record<string, string> = {};
  const names = value?.accountNames;
  if (names && typeof names === 'object' && !Array.isArray(names)) {
    for (const [key, label] of Object.entries(names).slice(0, MAX_PLACEMENTS)) {
      const split = key.indexOf(':');
      const kind = key.slice(0, split);
      const accountId = key.slice(split + 1);
      const trimmed = typeof label === 'string' ? label.trim() : '';
      if (isKind(kind) && accountIdValid(accountId) && trimmed && trimmed.length <= MAX_PROVIDER_NAME
        && !/[\u0000-\u001F\u007F]/.test(trimmed))
        accountNames[key] = trimmed;
    }
  }
  return {
    accounts,
    providers,
    strategies,
    ...(Object.keys(accountNames).length > 0 ? { accountNames } : {}),
  };
}

const file = createOverrideSettingsFile<PlacementFile>({
  filePath: () => ownerScopedUserDataPath('subscription-account-placement.json'),
  scopeKey: () => activeOwnerScopeKey() + profileHandoverEpoch(),
  defaults: { accounts: {}, providers: {}, strategies: {} },
  normalize: normalizePlacementFile,
  log: desktopMakerLogger,
  label: 'subscription-account-placement',
  maxBytes: 1024 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});

function updateAtomically(...args: Parameters<typeof file.updateAtomic>) {
  return runDesktopProviderWork(() => file.updateAtomic(...args));
}

export function accountProviderId(kind: SubscriptionProvider, accountId: string): string {
  if (kind === 'openai') {
    const api = apiKeyPoolMember(accountId);
    if (api) return api.providerId;
  }
  file.invalidateIfChanged(PLACEMENT_CACHE_MS);
  return file.read().accounts[keyOf(kind, accountId)] ?? kind;
}

export function providerAccounts<T extends { id: string }>(
  kind: SubscriptionProvider,
  accounts: readonly T[],
  providerId: string = kind,
): T[] {
  const providerOf = accountPlacementSnapshot(kind);
  return accounts.filter((account) => providerOf(account.id) === providerId);
}

function accountPlacementSnapshot(kind: SubscriptionProvider): (accountId: string) => string {
  const api = kind === 'openai' ? new Map(apiKeyPoolMembers().map(member => [member.id, member.providerId])) : undefined;
  file.invalidateIfChanged(PLACEMENT_CACHE_MS);
  const placements = file.read().accounts;
  return accountId => api?.get(accountId) ?? placements[keyOf(kind, accountId)] ?? kind;
}

export function accountSiblings<T extends { id: string }>(
  kind: SubscriptionProvider,
  accounts: readonly T[],
  accountId: string,
): T[] {
  const providerOf = accountPlacementSnapshot(kind);
  const providerId = providerOf(accountId);
  return accounts.filter((account) => providerOf(account.id) === providerId);
}

export function readMergedLegacyCodexAccountId(providerId: string): string | undefined {
  const ref = resolveSubscriptionPoolProvider(providerId);
  return ref && !ref.created && ref.kind === 'openai' ? pinnedOwnAccount(ref) : undefined;
}

export function readMergedProviderAccount(providerId: string): string | undefined {
  const ref = resolveSubscriptionPoolProvider(providerId);
  return ref ? pinnedOwnAccount(ref) : undefined;
}

export function readCreatedSubscriptionProviders(): Readonly<Record<string, CreatedSubscriptionProvider>> {
  file.invalidateIfChanged(PLACEMENT_CACHE_MS);
  return file.read().providers ?? {};
}

export function orderableProviderIds(providers: readonly { id: string; subscriptionPool?: SubscriptionProvider }[]): string[] {
  const created = readCreatedSubscriptionProvidersIfReadable();
  return providers.filter(provider => !provider.subscriptionPool || provider.id === provider.subscriptionPool
    || created?.[provider.id]?.kind === provider.subscriptionPool).map(provider => provider.id);
}

export function readCreatedSubscriptionProvidersIfReadable(): Readonly<Record<string, CreatedSubscriptionProvider>> | null {
  file.invalidateIfChanged();
  if (file.isUnreadable()) return null;
  return file.read().providers ?? {};
}

export interface SubscriptionPoolProviderRef {
  kind: SubscriptionProvider;
  providerId: string;
  ownAccount?: string;
  created?: true;
  apiKey?: true;
}

export function resolveSubscriptionPoolProvider(providerId: string | null | undefined): SubscriptionPoolProviderRef | null {
  if (!providerId) return null;
  if (isKind(providerId)) return { kind: providerId, providerId, ownAccount: 'default' };
  const api = apiKeyMemberForConnection(providerId);
  if (api) return { kind: 'openai', providerId, ownAccount: api.id, apiKey: true };
  const created = readCreatedSubscriptionProviders()[providerId];
  if (created) return { kind: created.kind, providerId, ownAccount: created.account, created: true };
  const legacy = readLegacyCodexAccountId(providerId);
  return legacy ? { kind: 'openai', providerId, ownAccount: legacy } : null;
}

export function readSubscriptionAccountPoolViewFields(
  providerId: string | null | undefined,
): { subscriptionPoolAlias: true; subscriptionPoolTarget?: string } | { subscriptionAccountPool: SubscriptionProvider } | null {
  if (!providerId) return null;
  const mergedAccount = readMergedProviderAccount(providerId);
  if (mergedAccount) {
    const ref = resolveSubscriptionPoolProvider(providerId);
    return {
      subscriptionPoolAlias: true,
      ...(ref ? { subscriptionPoolTarget: accountProviderId(ref.kind, mergedAccount) } : {}),
    };
  }
  const pool = resolveSubscriptionPoolProvider(providerId);
  const storedPool = pool ? readPool(pool.kind) : null;
  if (!pool || !storedPool) return null;
  if (!pool.apiKey) return { subscriptionAccountPool: pool.kind };
  const members = apiKeyPoolMembers(providerId);
  const standalone = members.length === 1
    && members[0]?.connectionId === providerId
    && providerAccounts(pool.kind, storedPool.accounts, providerId).length === 0;
  return standalone ? null : { subscriptionAccountPool: pool.kind };
}

export function isSubscriptionAccountPoolProvider(providerId: string | null | undefined): boolean {
  return readSubscriptionAccountPoolViewFields(providerId) !== null;
}

export function missingSubscriptionProviderKind(providerId: string): SubscriptionProvider | undefined {
  const kind = CREATED_PROVIDER_ID.exec(providerId)?.[1];
  return isKind(kind) && !resolveSubscriptionPoolProvider(providerId) ? kind : undefined;
}

export function pinnedOwnAccount(ref: SubscriptionPoolProviderRef): string | undefined {
  if (!ref.ownAccount) return undefined;
  if (ref.apiKey) return apiKeyMemberForConnection(ref.providerId)?.providerId === ref.providerId ? undefined : ref.ownAccount;
  const pool = readPool(ref.kind);
  return pool && providerAccounts(ref.kind, pool.accounts, ref.providerId).length === 0
    && (ref.kind !== 'openai' || !apiKeyPoolMembers(ref.providerId).length)
    && pool.accounts.some((account) => account.id === ref.ownAccount)
    ? ref.ownAccount : undefined;
}

export function accountOwnProvider(kind: SubscriptionProvider, accountId: string): string | undefined {
  const created = Object.entries(readCreatedSubscriptionProviders())
    .find(([, entry]) => entry.kind === kind && entry.account === accountId)?.[0];
  if (created) return created;
  if (accountId === 'default') return kind;
  if (kind !== 'openai') return undefined;
  return Object.entries(readOpenAiLegacyAccountsIfReadable() ?? {})
    .find(([, account]) => account === accountId)?.[0];
}

function assertOwner(owner: string): void {
  if (owner !== activeOwnerScopeKey()) throw new Error('Subscription account owner changed');
}

export async function placeSubscriptionAccount(
  kind: SubscriptionProvider,
  accountId: string | readonly string[],
  providerId: string,
  assertCanMove?: () => void,
): Promise<void> {
  const ids = typeof accountId === 'string' ? [accountId] : accountId;
  if (ids.some(id => !accountIdValid(id)) || !PROVIDER_ID.test(providerId))
    throw new Error('Account cannot be moved');
  if (ids.length === 0) return;
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    assertCanMove?.();
    const accounts = { ...value.accounts };
    for (const id of ids) accounts[keyOf(kind, id)] = providerId;
    return { accounts };
  });
}

export async function createSubscriptionProvider(
  kind: SubscriptionProvider,
  accountId: string,
  name: string,
  createId: () => string,
  prepare?: (providerId: string) => void,
  additionalAccountIds: readonly string[] = [],
): Promise<string> {
  const ids = [accountId, ...additionalAccountIds];
  if (ids.some(id => !accountIdValid(id))) throw new Error('Account cannot be moved');
  const owner = activeOwnerScopeKey();
  let providerId = '';
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    const providers = { ...(value.providers ?? {}) };
    do providerId = `${kind}-sub-${createId()}`; while (providers[providerId]);
    if (!CREATED_PROVIDER_ID.test(providerId)) throw new Error('Invalid subscription provider id');
    prepare?.(providerId);
    providers[providerId] = { kind, name: name.trim().slice(0, MAX_PROVIDER_NAME) || kind, account: accountId };
    return { providers, accounts: { ...value.accounts,
      ...Object.fromEntries(ids.map(id => [keyOf(kind, id), providerId])),
    } };
  });
  return providerId;
}

export async function discardUnusedSubscriptionAccountPlacement(kind: SubscriptionProvider, accountId: string, assertCurrent?: () => void): Promise<void> {
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    assertCurrent?.();
    const key = keyOf(kind, accountId);
    const accounts = { ...value.accounts };
    delete accounts[key];
    const accountNames = { ...(value.accountNames ?? {}) };
    delete accountNames[key];
    return { accounts, accountNames: Object.keys(accountNames).length > 0 ? accountNames : undefined };
  });
}

export function readSubscriptionAccountName(kind: SubscriptionProvider, accountId: string): string | undefined {
  file.invalidateIfChanged(PLACEMENT_CACHE_MS);
  return file.read().accountNames?.[keyOf(kind, accountId)];
}

export async function writeSubscriptionAccountName(
  kind: SubscriptionProvider,
  accountIds: readonly string[],
  label: string | null,
  assertCurrent?: () => void,
): Promise<void> {
  if (accountIds.some(id => !accountIdValid(id))) throw new Error('Invalid subscription account');
  if (accountIds.length === 0) return;
  const trimmed = typeof label === 'string' ? label.trim().slice(0, MAX_PROVIDER_NAME) : '';
  if (label !== null && (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)))
    throw new Error('Invalid subscription account name');
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    assertCurrent?.();
    const accountNames = { ...(value.accountNames ?? {}) };
    for (const id of accountIds) {
      const key = keyOf(kind, id);
      if (label === null) delete accountNames[key];
      else accountNames[key] = trimmed;
    }
    return { accountNames: Object.keys(accountNames).length > 0 ? accountNames : undefined };
  });
}

export function readProviderStrategy(providerId: string): RouteStrategy | undefined {
  file.invalidateIfChanged(PLACEMENT_CACHE_MS);
  return file.read().strategies?.[providerId];
}

export async function writeProviderStrategy(providerId: string, strategy: RouteStrategy, assertCurrent?: () => void): Promise<void> {
  if (isKind(providerId) || !PROVIDER_ID.test(providerId)) throw new Error('Invalid subscription provider');
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    assertCurrent?.();
    return { strategies: { ...(value.strategies ?? {}), [providerId]: strategy } };
  });
}

export async function deleteCreatedSubscriptionProvider(providerId: string, assertCurrent?: () => void): Promise<void> {
  const owner = activeOwnerScopeKey();
  let restoreOrder: (() => boolean) | undefined;
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    assertCurrent?.();
    if (!value.providers?.[providerId]) return {};
    restoreOrder = stageProviderOrderClear(providerId);
    const providers = { ...value.providers };
    delete providers[providerId];
    const strategies = { ...(value.strategies ?? {}) };
    delete strategies[providerId];
    const removedKeys = new Set(Object.entries(value.accounts).filter(([, id]) => id === providerId).map(([key]) => key));
    const accounts = Object.fromEntries(Object.entries(value.accounts).filter(([, id]) => id !== providerId));
    const accountNames = Object.fromEntries(Object.entries(value.accountNames ?? {}).filter(([key]) => !removedKeys.has(key)));
    return {
      providers,
      strategies,
      accounts,
      accountNames: Object.keys(accountNames).length > 0 ? accountNames : undefined,
    };
  }).catch(error => {
    if (restoreOrder && !restoreOrder()) {
      throw new Error('Subscription provider order could not be restored', { cause: error });
    }
    throw error;
  });
}

function openAiOwnProvider(
  providers: PlacementFile['providers'],
  legacyAccounts: Readonly<Record<string, string>> | null,
  accountId: string,
): string | undefined | null {
  const created = Object.entries(providers)
    .find(([, entry]) => entry.kind === 'openai' && entry.account === accountId)?.[0];
  if (created) return created;
  if (accountId === 'default') return 'openai';
  if (legacyAccounts === null) return null;
  return Object.entries(legacyAccounts).find(([, account]) => account === accountId)?.[0];
}

function openAiPlacementsWithoutRemoved(
  value: PlacementFile,
  isRemoved: (providerId: string) => boolean,
  legacyAccounts: Readonly<Record<string, string>> | null,
): PlacementFile['accounts'] | null {
  const { accounts, providers } = value;
  const next = { ...accounts };
  let changed = false;
  for (const removed of new Set(Object.values(accounts).filter(isRemoved))) {
    const entries = Object.entries(accounts)
      .filter(([key, providerId]) => providerId === removed && key.startsWith('openai:'))
      .map(([key]) => ({ key, own: openAiOwnProvider(providers, legacyAccounts, key.slice('openai:'.length)) }));
    if (entries.some(({ own }) => own === null)) continue;
    const targets = entries.filter((entry): entry is { key: string; own: string | undefined } =>
      entry.own !== null && (!entry.own || !isRemoved(entry.own)));
    const shared = targets.find(({ own }) => own)?.own ?? 'openai';
    for (const { key, own } of targets) next[key] = own ?? shared;
    changed ||= targets.length > 0;
  }
  return changed ? next : null;
}

export async function detachRemovedProviders(
  isRemoved: (providerId: string) => boolean,
  assertCurrent: () => void,
): Promise<void> {
  const owner = activeOwnerScopeKey();
  await detachApiKeyMembersOfRemovedProviders(isRemoved, assertCurrent);
  assertOwner(owner);
  file.invalidateIfChanged();
  if (file.isUnreadable()) return;
  if (!openAiPlacementsWithoutRemoved(file.read(), isRemoved, readOpenAiLegacyAccountsIfReadable())) return;
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    assertCurrent();
    const accounts = openAiPlacementsWithoutRemoved(value, isRemoved, readOpenAiLegacyAccountsIfReadable());
    return accounts && { accounts };
  });
}

export async function detachMissingProviders(connectionIds: ReadonlySet<string>, assertCurrent: () => void): Promise<void> {
  await detachRemovedProviders((providerId) => {
    if (isKind(providerId) || connectionIds.has(providerId)) return false;
    const created = readCreatedSubscriptionProvidersIfReadable();
    return created !== null && !Object.hasOwn(created, providerId);
  }, assertCurrent);
}

export async function renameCreatedSubscriptionProvider(
  providerId: string,
  name: string,
  options?: { onlyIfGenerated?: boolean; identities?: readonly (string | undefined)[]; assertCurrent?: () => void },
): Promise<void> {
  const owner = activeOwnerScopeKey();
  await updateAtomically(({ value }) => {
    assertOwner(owner);
    options?.assertCurrent?.();
    const current = value.providers?.[providerId];
    if (!current) return {};
    const nextName = name.trim().slice(0, MAX_PROVIDER_NAME) || current.name;
    if (nextName === current.name) return {};
    if (options?.onlyIfGenerated && !isGeneratedSubscriptionProviderName(current.name, options.identities)) {
      return {};
    }
    return { providers: { ...value.providers, [providerId]: { ...current, name: nextName } } };
  });
}

export function readOpenAiMergedLegacyAccountsIfReadable(): Readonly<Record<string, string>> | null {
  const aliases = readOpenAiLegacyAccountsIfReadable();
  file.invalidateIfChanged();
  if (!aliases || file.isUnreadable()) return null;
  return Object.fromEntries(
    Object.entries(aliases).filter(([providerId, accountId]) => accountProviderId('openai', accountId) !== providerId),
  );
}

export async function restoreAutoMergedLegacyCodexAccounts(
  connectionIds: ReadonlySet<string>,
  options: {
    disable(providerId: string): void;
    isDisabled(providerId: string): boolean;
    isCurrent?: () => boolean;
  },
): Promise<boolean> {
  file.invalidateIfChanged();
  const aliases = readOpenAiLegacyAccountsIfReadable();
  if (!aliases || file.isUnreadable()) return false;
  const pool = readPool('openai');
  if (!pool) return false;
  const placed = file.read().accounts;
  const owner = activeOwnerScopeKey();
  const assertCurrent = () => {
    if (owner !== activeOwnerScopeKey() || options.isCurrent?.() === false)
      throw new Error('Subscription account owner changed');
  };
  const restore: Array<[providerId: string, accountId: string]> = [];
  const forget: string[] = [];
  for (const [providerId, accountId] of Object.entries(aliases)) {
    if (!connectionIds.has(providerId)) continue;
    if (!pool.accounts.some((account) => account.id === accountId)) forget.push(providerId);
    else if (!Object.hasOwn(placed, keyOf('openai', accountId))) restore.push([providerId, accountId]);
  }
  const unpause = new Map<string, string>();
  for (const account of pool.accounts) {
    if (!account.paused) continue;
    const placedIn = placed[keyOf('openai', account.id)];
    const own = restore.find(([, accountId]) => accountId === account.id)?.[0]
      ?? (placedIn !== undefined && aliases[placedIn] === account.id && options.isDisabled(placedIn)
        ? placedIn : undefined);
    if (own) unpause.set(account.id, own);
  }
  if (!restore.length && !forget.length && !unpause.size) return false;
  assertCurrent();
  for (const providerId of [...unpause.values(), ...forget]) options.disable(providerId);
  if (restore.length) {
    await updateAtomically(({ value }) => {
      assertCurrent();
      return {
        accounts: {
          ...value.accounts,
          ...Object.fromEntries(restore.map(([providerId, accountId]) => [keyOf('openai', accountId), providerId])),
        },
      };
    });
  }
  if (unpause.size || forget.length) {
    await updatePool('openai', (current) => {
      assertCurrent();
      const legacy = Object.fromEntries(
        Object.entries(current.legacyCodexAccounts ?? {}).filter(([providerId]) => !forget.includes(providerId)),
      );
      return {
        ...current,
        ...(current.legacyCodexAccounts ? { legacyCodexAccounts: legacy } : {}),
        accounts: current.accounts.map((account) =>
          unpause.has(account.id) && accountProviderId('openai', account.id) !== 'openai'
            ? { ...account, paused: false }
            : account,
        ),
      };
    });
  }
  return true;
}

export function isUpgradeSplitProvider(providerId: string, entry: CreatedSubscriptionProvider): boolean {
  const prefix = `${entry.kind}-sub-`;
  if (!providerId.startsWith(prefix)) return false;
  const key = keyOf(entry.kind, entry.account);
  for (let collision = 0; collision < UPGRADE_SPLIT_ID_ATTEMPTS; collision++) {
    if (providerId === prefix + createHash('sha256').update(`${key}:${collision}`).digest('hex').slice(0, 8)) return true;
  }
  return false;
}
