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
  const resets = activePoolCooldowns(input.coolingScopes, input.model, input.now).map((item) => item.retryAt);
  return { available: false, quotaLimit: { untilMs: resets.length > 0 ? Math.max(...resets) : null } };
}
