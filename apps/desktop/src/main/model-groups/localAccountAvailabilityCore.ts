import { activePoolCooldowns } from '../provider-group/cooling.js';
import type { ModelGroupQuotaLimit } from './pick.js';

export function localAccountAvailability(input: {
  usable: boolean;
  cooling: boolean;
  coolingScopes: Record<string, number> | undefined;
  model: string;
  now: number;
}): { available: boolean; quotaLimit?: ModelGroupQuotaLimit } {
  if (!input.usable) return { available: false };
  if (!input.cooling) return { available: true };
  const quotaResets = activePoolCooldowns(input.coolingScopes, input.model, input.now)
    .filter((item) => item.scope !== '')
    .map((item) => item.retryAt);
  if (quotaResets.length === 0) return { available: false };
  return { available: false, quotaLimit: { untilMs: Math.max(...quotaResets) } };
}
