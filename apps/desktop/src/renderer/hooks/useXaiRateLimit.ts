import type { XaiRateLimitSnapshot } from '../../shared/xaiRateLimit';
import { createSubscriptionUsageCache } from './subscriptionUsageCache';
export type { XaiRateLimitSnapshot };

const caches = new Map<
  string,
  ReturnType<typeof createSubscriptionUsageCache<XaiRateLimitSnapshot>>
>();
export function useXaiRateLimit(enabled: boolean, providerId = 'xai'): XaiRateLimitSnapshot | null {
  let cache = caches.get(providerId);
  if (!cache) {
    cache = createSubscriptionUsageCache<XaiRateLimitSnapshot>(() => ({
      subscribe: window.electronAPI?.maker?.usage?.onXaiRateLimitChanged
        ? (cb) => window.electronAPI.maker.usage.onXaiRateLimitChanged(cb, providerId)
        : undefined,
    }));
    caches.set(providerId, cache);
  }
  return cache.useSnapshot(enabled);
}
