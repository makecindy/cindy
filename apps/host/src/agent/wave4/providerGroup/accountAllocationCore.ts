import type { ProviderGroupCooling } from '../../../../../desktop/src/main/provider-group/cooling.js';
import type { ProviderGroupRuntimePorts } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import type { SubscriptionProvider } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import type { AcquireMixedAccount } from './mixedPoolCore.js';
import type { HostSubscriptionAccountFactsSource, SubscriptionAccountFactsOwner } from './subscriptionAccountFactsCore.js';

export interface GroupAccountAllocator {
  readonly acquire: AcquireMixedAccount;
  readonly readSubscriptionPoolScheduling: ProviderGroupRuntimePorts['readSubscriptionPoolScheduling'];
  canSwitchAccount?(providerId: string, hostSessionId: string, model: string, check: () => void, reservePercent?: number): Promise<boolean>;
  memoryCooling(provider: SubscriptionProvider, accountId: string): ProviderGroupCooling | undefined;
  load?(accountId: string): number;
  close(): Promise<void>;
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
  const retiring = new Set<Promise<void>>();

  function retire() {
    const previous = live;
    live = null;
    if (!previous) return;
    const settled = () => { retiring.delete(work); };
    const work: Promise<void> = previous.allocator.close().then(settled, settled);
    retiring.add(work);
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
          facts(provider, accountId, check, options) {
            current();
            return source.facts(provider, accountId, check, options);
          },
          invalidate(provider, accountId, reason) {
            current();
            source.invalidate(provider, accountId, reason);
          },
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
    canSwitchAccount: (providerId: string, hostSessionId: string, model: string, check: () => void, reservePercent?: number): Promise<boolean> =>
      current()?.canSwitchAccount?.(providerId, hostSessionId, model, check, reservePercent) ?? Promise.resolve(false),
    allocator: (): GroupAccountAllocator | null => current(),
    memoryCooling: (provider: SubscriptionProvider, accountId: string): ProviderGroupCooling | undefined =>
      current()?.memoryCooling(provider, accountId),
    load: (accountId: string): number => live?.allocator.load?.(accountId) ?? 0,
    invalidateAccount(provider: SubscriptionProvider, accountId: string, reason: 'quota-reset'): void {
      if (!closed) adopted?.facts.invalidate(provider, accountId, reason);
    },
    async close(): Promise<void> {
      closed = true;
      adopted = null;
      retire();
      await Promise.all(retiring);
    },
  };
}

export type GroupAccountAllocation = ReturnType<typeof createGroupAccountAllocation>;
