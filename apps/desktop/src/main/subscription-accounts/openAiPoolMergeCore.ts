import { isDeepStrictEqual } from 'node:util';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../maker-host/nativeProviderAuthBinding.js';
import type { ProviderGroupBinding } from '../provider-group/bindings.js';
import { withLocalProviderGroupAccounts, type ProviderGroupConfig } from '../../shared/providerGroup.js';
import { openAiAccountGroupKind } from '../../shared/openAiAccountGroup.js';
import { subscriptionBrandName } from '../../shared/subscriptionProviderName.js';
import { apiKeyMemberForConnection, migratedLocalAccountGroup, pendingNativePoolImport, saveApiKeyPoolMembers } from './apiKeyMembers.js';
import { accountProviderId, placeSubscriptionAccount, providerAccounts, renameCreatedSubscriptionProvider, resolveSubscriptionPoolProvider, writeProviderStrategy } from './placement.js';
import { readPool, updatePool } from './store.js';

export interface LegacyOpenAiPoolPorts {
  ownerKey(): string;
  captureScope(): () => void;
  withMutation<T>(task: () => Promise<T>): Promise<T>;
  readStoredGroup(providerId: string): ProviderGroupConfig | null;
  listBindings(): Record<string, ProviderGroupBinding>;
}

export async function attachExistingOpenAiPool(assertCurrent: () => void): Promise<void> {
  if (readPool('openai') || !isNativeProviderAuthBound('openai')) return;
  await updatePool('openai', current => {
    assertCurrent();
    return isNativeProviderAuthSharedSystemCredential('openai') ? current : { ...current, legacyCodexDefault: true };
  });
}

export function connectionKind(id: string) {
  const row = getActiveCatalog().providers.find(provider => provider.id === id);
  return row && openAiAccountGroupKind(row);
}

export function createLegacyOpenAiPoolImport(ports: LegacyOpenAiPoolPorts) {
  async function migrate(providerId: string, previous: ProviderGroupConfig, assertWritable?: () => void) {
    const assertOwner = ports.captureScope();
    await ports.withMutation(async () => {
      const assertCurrent = () => {
        assertOwner();
        assertWritable?.();
        if (!isDeepStrictEqual(ports.readStoredGroup(providerId), previous)) throw new Error('The account group changed');
      };
      assertCurrent();
      if (migratedLocalAccountGroup(providerId) || !previous.localAccountIds?.length) return;
      await attachExistingOpenAiPool(assertCurrent);
      const local = withLocalProviderGroupAccounts(previous, providerId).members.filter(member => member.kind === 'local');
      const pool = readPool('openai');
      if (!pool) throw new Error('Subscription pool not available');
      const pending = pendingNativePoolImport(providerId);
      const sources = local.map(member => {
        if (connectionKind(member.providerId) === 'apiKey') {
          const existing = apiKeyMemberForConnection(member.providerId);
          if (existing && existing.providerId !== providerId) throw new Error('The account already belongs to another provider');
          return { member, native: [] as string[] };
        }
        const ref = resolveSubscriptionPoolProvider(member.providerId);
        if (ref?.kind !== 'openai') throw new Error('Unknown OpenAI account');
        const saved = pending && Object.hasOwn(pending, member.providerId) ? pending[member.providerId] : undefined;
        if ((pending && !saved) || saved?.some(id => !pool.accounts.some(account => account.id === id)
          || ![member.providerId, providerId].includes(accountProviderId('openai', id)))) {
          throw new Error('Subscription account changed during import');
        }
        const current = pending && member.providerId === providerId ? []
          : providerAccounts('openai', pool.accounts, member.providerId).map(account => account.id);
        const native = [...new Set([...(saved ?? []), ...current])];
        if (!pending && !native.length && ref.ownAccount && accountProviderId('openai', ref.ownAccount) === providerId) native.push(ref.ownAccount);
        return { member, native, subscription: true, ownAccount: ref.ownAccount };
      });
      let missing = sources.filter(source => source.subscription && !source.native.length);
      if (pending && missing.length > 1) {
        for (const { native, ownAccount } of missing) {
          if (ownAccount && pool.accounts.some(account => account.id === ownAccount)
            && accountProviderId('openai', ownAccount) === providerId) native.push(ownAccount);
        }
        missing = missing.filter(source => !source.native.length);
      }
      if (missing.length > 1 || (missing.length && !pending)) throw new Error('Subscription account not available');
      const byId = new Map(sources.flatMap(({ member, native }) => native.map(id => [id, member] as const)));
      const placed = new Set(pending ? providerAccounts('openai', pool.accounts, providerId).map(account => account.id) : []);
      const remaining = [...placed].filter(id => !byId.has(id));
      if (missing.length && !remaining.length) throw new Error('Subscription account not available');
      const recovered = missing[0];
      if (recovered?.member.providerId === providerId && recovered.ownAccount && remaining.includes(recovered.ownAccount)) {
        byId.set(recovered.ownAccount, recovered.member);
      }
      const keys = sources.filter(source => !source.subscription).map(({ member }) => ({
        connectionId: member.providerId, weight: member.weight, limit: member.limit,
        limitSet: member.limitSet, paused: member.paused,
      }));
      await saveApiKeyPoolMembers(providerId, keys, assertCurrent, undefined, undefined, undefined, false,
        Object.fromEntries(sources.filter(source => source.subscription)
          .map(({ member, native }) => [member.providerId, native])));
      await updatePool('openai', current => {
        assertCurrent();
        return { ...current, ...(providerId === 'openai' ? { strategy: previous.strategy } : {}),
          accounts: current.accounts.map(account => {
            const member = byId.get(account.id);
            if (!member || (member.providerId !== providerId && placed.has(account.id))) return account;
            const oldSettings = previous.localAccountSettings;
            const weight = oldSettings?.weights?.[member.providerId];
            const explicitLimit = oldSettings?.limits && Object.hasOwn(oldSettings.limits, member.providerId);
            return { ...account, ...(weight === undefined ? {} : { weight }),
              ...(explicitLimit ? { limit: member.limit, limitSet: member.limitSet } : {}),
              ...(member.paused ? { paused: true } : {}) };
          }) };
      });
      await placeSubscriptionAccount('openai', [...byId.keys()], providerId, assertCurrent);
      if (providerId !== 'openai') await writeProviderStrategy(providerId, previous.strategy, assertCurrent);
      const keyByMember = new Map(sources.filter(source => !source.subscription)
        .map(({ member }) => [member.key, member.providerId]));
      const legacyBindings = Object.fromEntries(Object.entries(ports.listBindings()).flatMap(([sessionId, binding]) => {
        if (binding.providerId !== providerId || binding.groupDeviceId) return [];
        const connectionId = keyByMember.get(binding.memberKey);
        return connectionId ? [[sessionId, { source: providerId, connectionId }]] : [];
      }));
      const orderSlot = recovered ?? sources.find(source => source.subscription && source.member.providerId === providerId);
      const order = sources.flatMap(source => {
        if (!source.subscription) return [source.member.providerId];
        return source === orderSlot ? [...source.native, ...remaining] : source.native;
      });
      await saveApiKeyPoolMembers(providerId, keys, assertCurrent, order, legacyBindings, previous.autoSwitch);
      assertCurrent();
      if (order.length >= 2 && resolveSubscriptionPoolProvider(providerId)?.created) {
        const identities = providerAccounts('openai', readPool('openai')?.accounts ?? [], providerId)
          .map((account) => account.lastConfirmedIdentity)
          .filter((value): value is string => Boolean(value));
        await renameCreatedSubscriptionProvider(providerId, subscriptionBrandName('openai'), { onlyIfGenerated: true, identities, assertCurrent });
        assertCurrent();
      }
    });
  }

  function legacyGroup(providerId: string): ProviderGroupConfig | null {
    if (migratedLocalAccountGroup(providerId)) return null;
    const raw = ports.readStoredGroup(providerId);
    return raw?.localAccountIds?.length ? raw : null;
  }

  const imports = new Map<string, Promise<void>>();
  async function prepare(providerId: string, assertWritable?: () => void): Promise<void> {
    const raw = legacyGroup(providerId);
    if (!raw) return;
    const key = JSON.stringify([ports.ownerKey(), providerId]);
    const pending = imports.get(key);
    if (pending) return pending;
    const task = migrate(providerId, raw, assertWritable).finally(() => imports.delete(key));
    imports.set(key, task);
    return task;
  }

  return { migrate, prepare, pending: (providerId: string) => legacyGroup(providerId) !== null };
}
