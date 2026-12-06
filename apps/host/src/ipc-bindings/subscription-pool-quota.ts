/**
 * Host IPC binding for `maker:subscription-pool:quota`. The device-link channel
 * already answers this request from the Host; both callers share
 * `subscription-pool-quota.ts` so the local route cannot drift from it.
 */

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createSubscriptionPoolQuotaReader } from '../subscription-pool-quota.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

interface SubscriptionPoolQuotaResult {
  providerId: string;
  model?: string;
  scheduling?: unknown;
  available?: boolean | null;
  pooled?: boolean;
  usage?: unknown;
  schedulingVersion?: number;
}

const SUBSCRIPTION_POOL_QUOTA_FIELDS = {
  providerId: 'required',
  model: 'optional',
  scheduling: 'optional',
  available: 'optional',
  pooled: 'optional',
  usage: 'optional',
  schedulingVersion: 'optional',
} as const satisfies ResultFields<SubscriptionPoolQuotaResult>;

export const SUBSCRIPTION_POOL_QUOTA_RESULT_FIELDS: HostIpcResultFields = {
  'maker:subscription-pool:quota': { result: SUBSCRIPTION_POOL_QUOTA_FIELDS },
};

export interface SubscriptionPoolQuotaIpcDeps {
  subscriptionPoolQuota: {
    readUsage(providerId: string): Promise<unknown | null | undefined>;
    isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
    isOwnerBoundaryPending(): boolean;
  };
}

export function subscriptionPoolQuotaIpcBindings(
  { subscriptionPoolQuota: deps }: SubscriptionPoolQuotaIpcDeps,
): Record<string, HostIpcBinding> {
  const assertCurrent = (ctx: HostIpcHandlerContext) => {
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };

  return {
    'maker:subscription-pool:quota': (args, ctx) => {
      assertCurrent(ctx);
      return createSubscriptionPoolQuotaReader({
        readUsage: deps.readUsage,
        assertCurrent: () => assertCurrent(ctx),
      })(args);
    },
  };
}
