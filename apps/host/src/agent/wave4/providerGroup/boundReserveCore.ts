import { accountReserveOf } from '../../../../../desktop/src/main/subscription-accounts/accountReserve.js';
import { poolBoundBelowReserve, type PoolAvailabilityFacts } from '../../../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import type { SubscriptionPoolConfig, SubscriptionProvider } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import type { SubscriptionAccountFactsOptions } from './subscriptionAccountFactsCore.js';

export interface HostBoundReserveBinding {
  accountId: string;
  via?: string;
}

export interface HostBoundReservePorts {
  held(): boolean;
  holdGeneration(): number;
  binding(key: string, provider: SubscriptionProvider): HostBoundReserveBinding | undefined;
  apiKeyMember(accountId: string): { providerId: string } | undefined;
}

export interface HostBoundReserveReads {
  resolve(providerId: string): { kind: SubscriptionProvider; providerId: string; apiKey?: true } | null;
  readPool(provider: SubscriptionProvider): SubscriptionPoolConfig | null;
  ownerOf(provider: SubscriptionProvider, accountId: string): string;
  defaultBound(provider: SubscriptionProvider, pool: SubscriptionPoolConfig): boolean;
  facts(provider: SubscriptionProvider, accountId: string, check: () => void, options?: SubscriptionAccountFactsOptions): Promise<PoolAvailabilityFacts | null>;
  now?(): number;
}

export type HostBoundReserveScope = () => { current(): boolean } | null;

export type HostReadBoundSubscriptionBelowReserve = (
  providerId: string, sessionId: string, model: string, reservePercent: number, nativeSessionId?: string | null,
) => Promise<boolean | undefined>;

class StaleBoundReserve extends Error {}

export function createHostBoundReserveReader(
  reads: HostBoundReserveReads, ports: HostBoundReservePorts, scope: HostBoundReserveScope,
): HostReadBoundSubscriptionBelowReserve {
  return async (providerId, sessionId, model, reservePercent, nativeSessionId) => {
    try {
      const read = scope();
      if (!read || ports.held()) return undefined;
      const holdAt = ports.holdGeneration();
      const stale = () => !read.current() || ports.held() || ports.holdGeneration() !== holdAt;
      const check = () => { if (stale()) throw new StaleBoundReserve('bound subscription reserve read changed'); };
      const ref = reads.resolve(providerId);
      if (!ref) return undefined;
      if (ref.apiKey) return false;
      const kind = ref.kind;
      const keys = [sessionId ? `task:${sessionId}` : '', nativeSessionId ? `native:${nativeSessionId}` : ''];
      const bindingKey = keys.find(key => !!key && !!ports.binding(key, kind));
      const binding = bindingKey ? ports.binding(bindingKey, kind) : undefined;
      if (!bindingKey || !binding) return undefined;
      if (kind === 'openai' && ports.apiKeyMember(binding.accountId)?.providerId === ref.providerId) return false;
      if (ref.providerId !== (binding.via ?? kind) && ref.providerId !== reads.ownerOf(kind, binding.accountId)) return undefined;
      const current = () => {
        const pool = reads.readPool(kind);
        return !!pool
          && !(pool.disconnected === true && reads.ownerOf(kind, binding.accountId) === kind)
          && pool.accounts.some(account => account.id === binding.accountId)
          && (binding.accountId !== 'default' || reads.defaultBound(kind, pool))
          && ports.binding(bindingKey, kind)?.accountId === binding.accountId;
      };
      if (!current()) return undefined;
      const reserve = accountReserveOf(reads.readPool(kind)?.accounts.find(account => account.id === binding.accountId),
        reads.ownerOf(kind, binding.accountId), reservePercent, sessionId);
      if (reserve.percent <= 0) return reservePercent > 0 ? false : undefined;
      const facts = await reads.facts(kind, binding.accountId, check, { reservePercent: reserve.percent }).catch(() => null);
      check();
      if (!facts || facts.unavailable) return current() ? true : undefined;
      if (!current() || !facts.authenticated) return undefined;
      return poolBoundBelowReserve(kind, facts.usage ?? {}, model, reserve, reads.now?.() ?? Date.now());
    } catch {
      return undefined;
    }
  };
}
