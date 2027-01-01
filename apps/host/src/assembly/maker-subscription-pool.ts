import {
  SUBSCRIPTION_POOL_QUOTA_RESULT_FIELDS, subscriptionPoolQuotaIpcBindings, type SubscriptionPoolQuotaIpcDeps,
} from '../ipc-bindings/subscription-pool-quota.js';
import type { HostFamilyAssembly } from './context.js';

export type HostSubscriptionPoolQuotaAssemblyPorts = Pick<SubscriptionPoolQuotaIpcDeps['subscriptionPoolQuota'], 'readUsage' | 'readProviderAccountUsage'>;

declare module './family-ports.js' {
  interface HostFamilySources { readonly subscriptionPoolQuota: HostSubscriptionPoolQuotaAssemblyPorts; }
}

export const makerSubscriptionPoolFamily = {
  ports: { subscriptionPoolQuota: 'lazy' },
  family: 'maker-subscription-pool',
  resultFields: SUBSCRIPTION_POOL_QUOTA_RESULT_FIELDS,
  bind: ctx => subscriptionPoolQuotaIpcBindings({ subscriptionPoolQuota: { ...ctx.subscriptionPoolQuota, ...ctx.ownerIngress } }),
} satisfies HostFamilyAssembly;
