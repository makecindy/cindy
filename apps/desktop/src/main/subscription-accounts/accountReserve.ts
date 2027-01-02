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
  const inherited = readInheritedAutoReservePercent(providerId);
  const own = account?.reservePercent !== undefined;
  // A task with no model-group route is handed the provider-wide percent as its requested floor.
  // That is the inherited value coming back, so the account's own percent replaces it.
  const floor = own && requested === inherited ? 0 : requested;
  return combineReserve(account, own ? 0 : inherited, floor);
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
