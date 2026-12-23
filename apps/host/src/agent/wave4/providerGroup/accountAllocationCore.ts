import type { ProviderGroupCooling } from '../../../../../desktop/src/main/provider-group/cooling.js';
import type { ProviderGroupRuntimePorts } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import type { SubscriptionProvider } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import type { AcquireMixedAccount } from './mixedPoolCore.js';
import type { HostSubscriptionAccountFactsSource, SubscriptionAccountFactsOwner } from './subscriptionAccountFactsCore.js';

export interface GroupAccountAllocator {
  readonly acquire: AcquireMixedAccount;
  readonly readSubscriptionPoolScheduling: ProviderGroupRuntimePorts['readSubscriptionPoolScheduling'];
  memoryCooling(provider: SubscriptionProvider, accountId: string): ProviderGroupCooling | undefined;
  close(): void;
}

export interface GroupAccountAllocationPorts {
  owner(): string | null;
  create(facts: HostSubscriptionAccountFactsSource, owner: SubscriptionAccountFactsOwner): GroupAccountAllocator;
}

export type GroupAccountFactsFactory = (owner: SubscriptionAccountFactsOwner) => HostSubscriptionAccountFactsSource;

export function createGroupAccountAllocation(ports: GroupAccountAllocationPorts) {
  let adopted: { facts: HostSubscriptionAccountFactsSource; owner: SubscriptionAccountFactsOwner } | null = null;
  let live: { owner: string; facts: HostSubscriptionAccountFactsSource; allocator: GroupAccountAllocator } | null = null;
  let closed = false;

  function retire() {
    const previous = live;
    live = null;
    previous?.allocator.close();
  }

  function current(): GroupAccountAllocator | null {
    if (closed || !adopted) return null;
    const owner = ports.owner();
    if (owner === null) return null;
    const { facts } = adopted;
    if (live && (live.owner !== owner || live.facts !== facts)) retire();
    live ??= { owner, facts, allocator: ports.create(facts, adopted.owner) };
    return live.allocator;
  }

  return {
    accountFacts(factory: GroupAccountFactsFactory): GroupAccountFactsFactory {
      return owner => {
        const source = factory(owner);
        const facts: HostSubscriptionAccountFactsSource = {
          ...source,
          close() {
            if (adopted?.facts === facts) {
              adopted = null;
              retire();
            }
            source.close();
          },
        };
        adopted = { facts, owner };
        retire();
        return facts;
      };
    },
    acquireAccount: (): AcquireMixedAccount | null => current()?.acquire ?? null,
    allocator: (): GroupAccountAllocator | null => current(),
    memoryCooling: (provider: SubscriptionProvider, accountId: string): ProviderGroupCooling | undefined =>
      current()?.memoryCooling(provider, accountId),
    close(): void {
      closed = true;
      adopted = null;
      retire();
    },
  };
}

export type GroupAccountAllocation = ReturnType<typeof createGroupAccountAllocation>;
