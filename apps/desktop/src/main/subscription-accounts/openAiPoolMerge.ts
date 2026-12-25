import { activeOwnerScopeKey } from '../appSessionState.js';
import { captureProviderManagementScope, withProviderGroupMutation } from '../provider-group/managementScope.js';
import { readStoredProviderGroup } from '../provider-group/store.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { listProviderGroupBindings } from '../provider-group/bindings.desktop.js';
import { apiKeyPoolMembers, saveApiKeyPoolMembers } from './apiKeyMembers.js';
import { placeSubscriptionAccount, providerAccounts, readMergedProviderAccount, renameCreatedSubscriptionProvider, resolveSubscriptionPoolProvider } from './placement.js';
import { subscriptionBrandName } from '../../shared/subscriptionProviderName.js';
import { readPool } from './store.js';
import { attachExistingOpenAiPool, connectionKind, createLegacyOpenAiPoolImport } from './openAiPoolMergeCore.js';

export async function mergeOpenAiPoolConnections(source: string, target: string, assertCurrent: () => void) {
  await withProviderGroupMutation(async () => {
    assertCurrent();
    if (readMergedProviderAccount(source) || readMergedProviderAccount(target)) {
      throw new Error('Providers cannot be merged');
    }
    const from = connectionKind(source);
    const to = connectionKind(target);
    const pool = readPool('openai');
    const targetHasNative = providerAccounts('openai', pool?.accounts ?? [], target).length > 0;
    if (from === 'apiKey' && (to === 'subscription' || (to === 'apiKey' && targetHasNative))) {
      if (resolveSubscriptionPoolProvider(target)?.kind !== 'openai') throw new Error('Unknown subscription provider');
      if (target === 'openai') await attachExistingOpenAiPool(assertCurrent);
      if (!readPool('openai')) throw new Error('Subscription pool not available');
      if (providerAccounts('openai', pool?.accounts ?? [], source).length
        || apiKeyPoolMembers(source).some(member => member.connectionId !== source)) throw new Error('The source has other accounts');
      await saveApiKeyPoolMembers(target, [{ connectionId: source }], assertCurrent, undefined, undefined, undefined, true);
      assertCurrent();
      if (resolveSubscriptionPoolProvider(target)?.created) {
        const identities = providerAccounts('openai', readPool('openai')?.accounts ?? [], target)
          .map((account) => account.lastConfirmedIdentity)
          .filter((value): value is string => Boolean(value));
        await renameCreatedSubscriptionProvider(target, subscriptionBrandName('openai'), { onlyIfGenerated: true, identities });
        assertCurrent();
      }
      return;
    }
    if (from !== 'subscription' || to !== 'apiKey' || source === 'openai')
      throw new Error('Providers cannot be merged');
    const accounts = providerAccounts('openai', readPool('openai')?.accounts ?? [], source);
    if (!accounts.length || apiKeyPoolMembers(source).length) throw new Error('Account not found');
    await saveApiKeyPoolMembers(target, [{ connectionId: target }], assertCurrent);
    await placeSubscriptionAccount('openai', accounts.map(account => account.id), target, assertCurrent);
  });
}

const legacy = createLegacyOpenAiPoolImport({
  ownerKey: () => activeOwnerScopeKey(),
  captureScope: () => captureProviderManagementScope(),
  withMutation: task => withProviderGroupMutation(task),
  readStoredGroup: providerId => readStoredProviderGroup(providerId),
  listBindings: () => listProviderGroupBindings(),
});

export function migrateLegacyOpenAiPool(providerId: string, previous: ProviderGroupConfig): Promise<void> {
  return legacy.migrate(providerId, previous);
}

export function prepareLegacyOpenAiPool(providerId: string): Promise<void> {
  return legacy.prepare(providerId);
}
