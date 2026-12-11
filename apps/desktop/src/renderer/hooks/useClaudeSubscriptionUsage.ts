import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage';
import { createSubscriptionUsageCache } from './subscriptionUsageCache';
export type { ClaudeSubscriptionUsageSnapshot };

function isSnapshot(v: unknown): v is ClaudeSubscriptionUsageSnapshot {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function reduceClaudeSubscriptionPush(
  current: ClaudeSubscriptionUsageSnapshot | null,
  payload: unknown,
): ClaudeSubscriptionUsageSnapshot | null {
  if (payload === null) return null;
  if (isSnapshot(payload)) return payload;
  return current;
}

export function resolvePersistedClaudeSubscriptionRead(
  persisted: unknown,
):
  | { action: 'clear' }
  | { action: 'apply'; snapshot: ClaudeSubscriptionUsageSnapshot }
  | { action: 'ignore' } {
  if (persisted === null) return { action: 'clear' };
  if (isSnapshot(persisted)) return { action: 'apply', snapshot: persisted };
  return { action: 'ignore' };
}

const caches = new Map<
  string,
  ReturnType<typeof createSubscriptionUsageCache<ClaudeSubscriptionUsageSnapshot>>
>();
function usageCache(providerId: string) {
  let cache = caches.get(providerId);
  if (!cache) {
    cache = createSubscriptionUsageCache<ClaudeSubscriptionUsageSnapshot>(() => ({
      read: window.electronAPI?.maker?.usage?.getClaudeSubscription
        ? () => window.electronAPI.maker.usage.getClaudeSubscription(providerId)
        : undefined,
      subscribe: window.electronAPI?.maker?.usage?.onClaudeSubscriptionChanged
        ? (cb) => window.electronAPI.maker.usage.onClaudeSubscriptionChanged(cb, providerId)
        : undefined,
    }));
    caches.set(providerId, cache);
  }
  return cache;
}

export function requestClaudeSubscriptionRefresh(providerId = 'anthropic', shareIfPending = false): void {
  usageCache(providerId).refresh(shareIfPending);
}

export function useClaudeSubscriptionUsage(
  enabled: boolean,
  providerId = 'anthropic',
  options: { live?: boolean } = {},
): ClaudeSubscriptionUsageSnapshot | null {
  return usageCache(providerId).useSnapshot(enabled, options);
}
