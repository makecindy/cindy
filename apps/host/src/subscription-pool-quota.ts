/**
 * Local and device-link callers share one conservative subscription-pool quota
 * reader. The Host does not run the Desktop account allocator, so scheduling and
 * per-model availability answer null (unknown) instead of fabricated capacity;
 * the usage branch reads the same pool projection the device-link channel uses.
 */
import { isSubscriptionPoolProviderIdShape } from '../../desktop/src/shared/subscriptionAccounts.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

export interface SubscriptionPoolQuotaDeps {
  readUsage(providerId: string): Promise<unknown | null | undefined>;
  /** Re-checked before every answer so a caller that lost the account gets no data. */
  assertCurrent?(): void;
  /** Device-link callers pass false for a shared-task guest; local windows are the owner. */
  schedulingAllowed?: boolean;
}

export function createSubscriptionPoolQuotaReader(deps: SubscriptionPoolQuotaDeps) {
  const check = () => deps.assertCurrent?.();

  return async ([providerId, model, scope]: readonly unknown[]): Promise<unknown> => {
    const scheduling = scope && typeof scope === 'object' && !Array.isArray(scope)
      ? scope as { scheduling?: unknown; ownComputer?: unknown; capability?: unknown }
      : null;
    if (scheduling?.scheduling === 1) {
      if (deps.schedulingAllowed === false) {
        throwIpcError('PERMISSION_DENIED', 'Account scheduling requires the owner');
      }
      if (
        !isSubscriptionPoolProviderIdShape(providerId)
        || typeof model !== 'string' || !model.trim() || model.length > 512
        || typeof scheduling.ownComputer !== 'boolean'
        || (scheduling.capability !== undefined && scheduling.capability !== 'image.generate')
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid subscription scheduling query');
      }
      check();
      return { providerId, model, scheduling: null };
    }
    if (!isSubscriptionPoolProviderIdShape(providerId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid subscription provider');
    }
    if (model !== undefined) {
      if (typeof model !== 'string' || !model.trim() || model.length > 512) {
        throwIpcError('INVALID_PARAMS', 'Invalid subscription model');
      }
      check();
      return { providerId, model, available: null };
    }
    const usage = await deps.readUsage(providerId);
    check();
    return {
      providerId,
      pooled: usage !== undefined,
      usage: usage ?? null,
    };
  };
}
