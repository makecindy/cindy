import { PROVIDER_GROUP_FAILURE_COOLDOWN_MS, type ProviderGroupCooling } from '../../../../../desktop/src/main/provider-group/cooling.js';
import type { ProviderGroupRuntimePorts } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import { mergePoolCooling, poolAccountModelAvailable, poolCoolingFor, poolProfileGroups,
  type PoolAvailabilityFacts } from '../../../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { parseSubscriptionPoolScheduling, type SubscriptionAccountConfig, type SubscriptionPoolConfig,
  type SubscriptionProvider } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostBoundReserveReader, type HostBoundReservePorts, type HostReadBoundSubscriptionBelowReserve } from './boundReserveCore.js';
import type { SubscriptionAccountFactsOptions } from './subscriptionAccountFactsCore.js';

type ReadScheduling = ProviderGroupRuntimePorts['readSubscriptionPoolScheduling'];
type ReadAvailability = ProviderGroupRuntimePorts['readSubscriptionPoolModelAvailability'];
type Check = () => void;

export interface HostPoolAccountFacts extends PoolAvailabilityFacts {
  signingIn?: boolean;
  accountKey?: string;
  models?: readonly string[];
}

export interface HostPoolRef {
  kind: SubscriptionProvider;
  providerId: string;
  apiKey?: true;
}

export interface HostPoolLegacyAccess {
  remote: boolean;
  ownComputer: boolean;
  newRoute: true;
}

export interface HostPoolSchedulingPorts extends HostBoundReservePorts {
  owner(): string | null;
  resolve(providerId: string): HostPoolRef | null;
  readPool(provider: SubscriptionProvider): SubscriptionPoolConfig | null;
  accountsOf(provider: SubscriptionProvider, accounts: readonly SubscriptionAccountConfig[], providerId: string): SubscriptionAccountConfig[];
  ownerOf(provider: SubscriptionProvider, accountId: string): string;
  facts(provider: SubscriptionProvider, accountId: string, check: Check, options?: SubscriptionAccountFactsOptions): Promise<HostPoolAccountFacts | null>;
  cooling(provider: SubscriptionProvider, accountId: string): readonly (ProviderGroupCooling | undefined)[];
  defaultBound(provider: SubscriptionProvider, pool: SubscriptionPoolConfig): boolean;
  legacyProviderId(accountId: string): string | undefined;
  legacyCanRun(importedProviderId: string, model: string, access: HostPoolLegacyAccess): boolean;
  allocator?(): { readSubscriptionPoolScheduling: ReadScheduling } | null;
  now?(): number;
}

export interface HostPoolSchedulingSources {
  readSubscriptionPoolScheduling: ReadScheduling;
  readSubscriptionPoolModelAvailability: ReadAvailability;
  readBoundSubscriptionBelowReserve: HostReadBoundSubscriptionBelowReserve;
  invalidate(): void;
  close(): void;
}

class StalePoolRead extends Error {}

function bare(model: string): string {
  return model.replace(/^chatgpt\//, '');
}

export function createHostPoolSchedulingSources(ports: HostPoolSchedulingPorts): HostPoolSchedulingSources {
  let generation = 0;
  let closed = false;
  const now = () => ports.now?.() ?? Date.now();
  const legacy = new Map<string, { raw: number; until: number }>();
  let legacyOwner: string | null = null;

  function fixedCooling(owner: string, key: string, value: ProviderGroupCooling | undefined, at: number): ProviderGroupCooling | undefined {
    if (typeof value !== 'number') return value;
    if (legacyOwner !== owner) {
      legacy.clear();
      legacyOwner = owner;
    }
    const seen = legacy.get(key);
    if (seen?.raw === value) return { '': seen.until };
    const until = Math.min(value, at + PROVIDER_GROUP_FAILURE_COOLDOWN_MS);
    legacy.set(key, { raw: value, until });
    return { '': until };
  }

  function scope(): { owner: string; check: Check; current(): boolean } | null {
    const owner = ports.owner();
    if (closed || !owner) return null;
    const at = generation;
    const current = () => !closed && generation === at && ports.owner() === owner;
    return { owner, current, check: () => { if (!current()) throw new StalePoolRead('subscription pool facts changed'); } };
  }

  function supportsModel(accountId: string, facts: HostPoolAccountFacts | null | undefined, model: string): boolean {
    if (ports.legacyProviderId(accountId)) return true;
    const wanted = bare(model);
    return !!facts?.authenticated && !!facts.models?.some(entry => bare(entry) === wanted);
  }

  async function availability(providerId: string, model: string, options: { remote?: boolean; ownComputer?: boolean },
    owner: string, check: Check): Promise<boolean | null> {
    const ref = ports.resolve(providerId);
    if (!ref) return null;
    const { kind } = ref;
    const pool = ports.readPool(kind);
    if (!pool) return null;
    const members = ports.accountsOf(kind, pool.accounts, ref.providerId);
    if (members.length < 2) return null;
    if (pool.disconnected === true && ref.providerId === kind) return false;
    const facts = await Promise.all(members.map(account => ports.facts(kind, account.id, check)));
    check();
    const latest = ports.readPool(kind);
    if (!latest || (latest.disconnected === true && ref.providerId === kind)) return false;
    const current = ports.accountsOf(kind, latest.accounts, ref.providerId);
    if (current.length < 2) return false;
    const factsOf = (id: string) => {
      const index = members.findIndex(account => account.id === id);
      return index < 0 ? undefined : facts[index];
    };
    const identity = (account: { id: string }) => {
      const value = factsOf(account.id);
      return value?.authenticated && !value.unavailable ? value.accountKey : undefined;
    };
    const ownerOf = (account: { id: string }) => ports.ownerOf(kind, account.id);
    if (poolProfileGroups(current, ownerOf, identity).length < 2) return null;
    const profiles = poolProfileGroups(latest.accounts, ownerOf, identity);
    const peers = (id: string) => profiles.find(group => group.some(account => account.id === id))?.map(account => account.id) ?? [id];
    const at = now();
    return current.some(account => {
      const index = members.findIndex(entry => entry.id === account.id);
      if (index < 0) return false;
      const value = facts[index];
      return poolAccountModelAvailable({
        provider: kind, model, now: at, paused: account.paused, facts: value,
        cooled: () => !!poolCoolingFor(kind, model, mergePoolCooling(peers(account.id).flatMap(id => ports.cooling(kind, id)
          .map((value, slot) => fixedCooling(owner, JSON.stringify([kind, id, slot]), value, at))), at)),
        signingIn: () => value?.signingIn === true,
        defaultUnbound: () => account.id === 'default' && !ports.defaultBound(kind, latest),
        supportsModel: () => supportsModel(account.id, value, model),
        legacyAllowed: () => {
          const imported = kind === 'openai' ? ports.legacyProviderId(account.id) : undefined;
          return !imported || ports.legacyCanRun(imported, model,
            { remote: options.remote === true, ownComputer: options.ownComputer === true, newRoute: true });
        },
      });
    });
  }

  const readBoundSubscriptionBelowReserve = createHostBoundReserveReader(ports, ports, scope);

  return {
    readBoundSubscriptionBelowReserve,
    async readSubscriptionPoolModelAvailability(providerId, model, options = {}) {
      try {
        const read = scope();
        if (!read) return null;
        const value = await availability(providerId, model, options, read.owner, read.check);
        return read.current() ? value : null;
      } catch {
        return null;
      }
    },
    async readSubscriptionPoolScheduling(providerId, model, options = {}) {
      try {
        const read = scope();
        const allocator = read ? ports.allocator?.() : null;
        if (!read || !allocator) return null;
        const value = await allocator.readSubscriptionPoolScheduling(providerId, model, options);
        return read.current() && value !== null ? parseSubscriptionPoolScheduling(value) : null;
      } catch {
        return null;
      }
    },
    invalidate() {
      generation++;
    },
    close() {
      closed = true;
    },
  };
}
