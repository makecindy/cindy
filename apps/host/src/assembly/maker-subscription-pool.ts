import {
  SUBSCRIPTION_POOL_QUOTA_RESULT_FIELDS, subscriptionPoolQuotaIpcBindings, type SubscriptionPoolQuotaIpcDeps,
} from '../ipc-bindings/subscription-pool-quota.js';
import type { HostFamilyAssembly } from './context.js';

export type HostSubscriptionPoolQuotaAssemblyPorts = Pick<SubscriptionPoolQuotaIpcDeps['subscriptionPoolQuota'], 'readUsage'>;

export const makerSubscriptionPoolFamily: HostFamilyAssembly = {
  family: 'maker-subscription-pool',
  resultFields: SUBSCRIPTION_POOL_QUOTA_RESULT_FIELDS,
  bind: ctx => subscriptionPoolQuotaIpcBindings({ subscriptionPoolQuota: { ...ctx.subscriptionPoolQuota, ...ctx.ownerIngress } }),
};
