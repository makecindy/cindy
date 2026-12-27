import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { parseProviderAccountUsage, parseProviderAccountUsageQuery, type ProviderAccountQuotaResult } from '../../../desktop/src/shared/providerAccountQuota.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { recordQuotaFailure } from '../provider-quota-diagnostics.js';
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
  'maker:provider-account-usage': {
    result: { status: 'required', accounts: 'required' },
    'result.accounts[]': {
      providerId: 'required', accountId: 'optional', status: 'required', updatedAtMs: 'required',
      windows: 'required', balances: 'required', quotaBalances: 'optional', unlimitedResetsAtMs: 'optional',
      credits: 'required', creditsUnlimited: 'required', prepaidUsd: 'required',
    },
    'result.accounts[].windows[]': {
      kind: 'required', label: 'required', models: 'optional', usedPercent: 'required',
      windowMinutes: 'required', resetsAtMs: 'required', expiresAtMs: 'optional', allowance: 'optional',
    },
    'result.accounts[].windows[].allowance': { remaining: 'required', total: 'required', unit: 'required' },
    'result.accounts[].balances[]': { currency: 'required', amount: 'required' },
    'result.accounts[].quotaBalances[]': {
      unit: 'required', remaining: 'required', total: 'required', resetsAtMs: 'required', expiresAtMs: 'optional',
    },
  },
  'maker:subscription-pool:quota': { result: SUBSCRIPTION_POOL_QUOTA_FIELDS },
};

export interface SubscriptionPoolQuotaIpcDeps {
  subscriptionPoolQuota: {
    readProviderAccountUsage(providerId?: string): Promise<ProviderAccountQuotaResult>;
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
    'maker:provider-account-usage': async ([raw], ctx) => {
      assertCurrent(ctx);
      const query = parseProviderAccountUsageQuery(raw);
      if (!query) throwIpcError('INVALID_PARAMS', 'Invalid provider quota query');
      let usage: ProviderAccountQuotaResult;
      try {
        usage = await deps.readProviderAccountUsage(query.providerId);
      } catch (error) {
        assertCurrent(ctx);
        if (isIpcError(error)) throw error;
        recordQuotaFailure('binding', error);
        throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read subscription accounts');
      }
      assertCurrent(ctx);
      const result = parseProviderAccountUsage(usage, query.providerId);
      if (!result) throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read subscription accounts');
      return result;
    },
    'maker:subscription-pool:quota': (args, ctx) => {
      assertCurrent(ctx);
      return createSubscriptionPoolQuotaReader({
        readUsage: deps.readUsage,
        assertCurrent: () => assertCurrent(ctx),
      })(args);
    },
  };
}
