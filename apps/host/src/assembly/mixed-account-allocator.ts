import { createSubscriptionAccountCoolingStore } from '../../../desktop/src/main/provider-group/coolingStore.js';
import { createMixedAccountAllocator, type MixedAccountPorts, type MixedCoolingStore } from '../agent/wave4/providerGroup/mixedAccountCore.js';
import type { HostSubscriptionAccountFactsSource } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';

export interface HostMixedAccountAllocatorDeps extends Omit<MixedAccountPorts, 'subscription' | 'knownSubscription' | 'credential' | 'rejectCredential'> {
  facts: Pick<HostSubscriptionAccountFactsSource, 'facts' | 'known' | 'onAccountChange'>
    & Partial<Pick<HostSubscriptionAccountFactsSource, 'credentialOf' | 'rejectCredential'>>;
}

export function createHostMixedAccountAllocator({ facts, ...ports }: HostMixedAccountAllocatorDeps) {
  const kind = ports.kind ?? 'openai';
  const allocator = createMixedAccountAllocator({
    ...ports,
    subscription: (accountId, check, fresh, reservePercent) => facts.facts(kind, accountId, check, { fresh, reservePercent }),
    knownSubscription: accountId => facts.known(kind, accountId),
    ...(facts.credentialOf && facts.rejectCredential ? {
      credential: (accountId: string) => facts.credentialOf?.(kind, accountId),
      rejectCredential: (accountId: string, failure: { owner: string; credential?: string }) => facts.rejectCredential?.(kind, accountId, failure),
    } : {}),
  });
  const stop = facts.onAccountChange(change => {
    if (change.reason === 'account-switch' || change.reason === 'quota-reset') allocator.clearCooling(change.provider, change.accountId);
  });
  return {
    ...allocator,
    close(): Promise<void> {
      stop();
      return allocator.close();
    },
  };
}

export function createHostSubscriptionCoolingStore(epoch: () => number): MixedCoolingStore {
  return { ...createSubscriptionAccountCoolingStore(), epoch };
}
