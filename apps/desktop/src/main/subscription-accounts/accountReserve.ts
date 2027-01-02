import { combineReserve, type AccountReserveSetting, type QuotaReserve } from '../../shared/accountReserve.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { readInheritedAutoReservePercent } from '../device-link/providerShareReserveRuntime.js';
import { isReserveGranted } from './reserveGrantCore.js';
import { accountProviderId } from './placement.js';
import { readPool } from './store.js';

const NO_RESERVE: QuotaReserve = { percent: 0 };

export function accountReserveOf(
  account: AccountReserveSetting | undefined, providerId: string, requested = 0, taskId?: string | null,
): QuotaReserve {
  if (isReserveGranted(taskId)) return NO_RESERVE;
  const own = account?.reservePercent !== undefined;
  // Without its own percent an account follows the provider-wide one as a standing floor.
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
