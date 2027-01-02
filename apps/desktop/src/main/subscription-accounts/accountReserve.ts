import { combineReserve, type AccountReserveSetting, type QuotaReserve } from '../../shared/accountReserve.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { readInheritedAutoReservePercent } from '../device-link/providerShareReserveRuntime.js';
import { isReserveGranted } from './reserveGrantCore.js';
import { accountProviderId } from './placement.js';
import { readPool } from './store.js';

export function grantedReserve(requested = 0): QuotaReserve {
  return requested > 0 ? { percent: requested, always: requested } : { percent: 0 };
}

export function accountReserveOf(
  account: AccountReserveSetting | undefined, providerId: string, requested = 0, taskId?: string | null,
): QuotaReserve {
  if (isReserveGranted(taskId)) return grantedReserve(requested);
  const own = account?.reservePercent !== undefined;
  const inherited = own ? 0 : readInheritedAutoReservePercent(providerId);
  return combineReserve(account, inherited, Math.max(requested, inherited));
}

export function subscriptionAccountReserve(
  provider: SubscriptionProvider, accountId: string, requested = 0, taskId?: string | null,
): QuotaReserve {
  const account = readPool(provider)?.accounts.find(entry => entry.id === accountId);
  return accountReserveOf(account, accountProviderId(provider, accountId), requested, taskId);
}

export function accountReserveView(account: AccountReserveSetting, providerId: string): AccountReserveSetting {
  const reservePercent = account.reservePercent ?? readInheritedAutoReservePercent(providerId);
  return {
    ...(reservePercent > 0 ? { reservePercent } : {}),
    ...(account.reserveUntilReset ? { reserveUntilReset: true as const } : {}),
  };
}
