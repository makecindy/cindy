import { sanitizeSubscriptionCapacityEstimates } from '@cindy/maker-shared/subscription-capacity';
import type { SubscriptionPoolView } from './subscriptionAccounts.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const MAX_REMOTE_COOLING_HORIZON_MS = 365 * 86_400_000;

function isAllowedCoolingScope(scope: string): boolean {
  return scope === '' || scope.startsWith('claude:') || scope.startsWith('model:');
}

function sanitizeCoolingScopes(raw: unknown, nowMs: number): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const maxUntil = nowMs + MAX_REMOTE_COOLING_HORIZON_MS;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [scope, until] of Object.entries(raw)) {
    if (count >= 64) break;
    if (
      scope.length <= 256
      && isAllowedCoolingScope(scope)
      && typeof until === 'number'
      && Number.isFinite(until)
      && until > 0
      && until <= maxUntil
    ) {
      out[scope] = until;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function parseRemoteSubscriptionPool(pool: unknown, providerId: string, nowMs: number): SubscriptionPoolView {
  if (!isRecord(pool) || pool.providerId !== providerId || typeof pool.configured !== 'boolean' ||
      !Array.isArray(pool.accounts) || !pool.accounts.every(account =>
        isRecord(account) && typeof account.id === 'string' && account.id.length > 0 &&
        typeof account.paused === 'boolean' && typeof account.running === 'number' &&
        ['ready', 'limited', 'signed-out', 'unavailable'].includes(String(account.status)))) {
    throw new Error('Invalid subscription pool response');
  }
  const typed = pool as unknown as SubscriptionPoolView;
  return {
    ...typed,
    accounts: typed.accounts.map((account) => {
      const rawAccount = account as unknown as Record<string, unknown>;
      const coolingScopes = sanitizeCoolingScopes(rawAccount.coolingScopes, nowMs);
      const capacity = sanitizeSubscriptionCapacityEstimates(rawAccount.capacity);
      const next: typeof account = { ...account };
      if (coolingScopes) {
        next.coolingScopes = coolingScopes;
      } else if ('coolingScopes' in next) {
        delete next.coolingScopes;
      }
      if (capacity) {
        next.capacity = capacity;
      } else if ('capacity' in next) {
        delete next.capacity;
      }
      return next;
    }),
  };
}
