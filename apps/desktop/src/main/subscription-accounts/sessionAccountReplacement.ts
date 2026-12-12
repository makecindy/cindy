import type { SubscriptionSessionAccountView } from '../../shared/subscriptionAccounts';

export function hasSamePoolReplacement(view: SubscriptionSessionAccountView | null, providerId: string): boolean {
  if (view?.routeProviderId !== providerId) return false;
  if (view.state === 'unavailable') return view.replacementProviderId === providerId;
  return view.state === 'bound'
    && (view.account.blocked === true || view.account.paused === true)
    && view.account.switchAvailable === true
    && (!view.replacementProviderId || view.replacementProviderId === providerId);
}
