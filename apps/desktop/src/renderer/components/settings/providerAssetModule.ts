import { BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES } from '../../../shared/billing';
import type {
  BillingCatalog,
  BillingCatalogOffer,
  BillingSubscription,
} from '../../../shared/billing';
import type { ModelAccessStatus } from '../../../shared/modelAccess';
import { isSupportedPurchaseOption } from '../../features/billing/purchaseSupport';
import type { ClaudeAccountUsageSnapshot } from '../../hooks/useClaudeAccountUsage';

export type ProviderAssetModuleState =
  | { kind: 'hidden' }
  | { kind: 'fault' }
  | { kind: 'balance'; available: string }
  | { kind: 'unlimited'; scope: 'quota' }
  | { kind: 'quota'; quota: ClaudeAccountUsageSnapshot }
  | { kind: 'loading'; scope: 'balance' | 'quota' }
  | { kind: 'unavailable'; scope: 'balance' | 'quota' };

export interface XdAssetModuleInput {
  billingAccessible: boolean;
  syncState: ModelAccessStatus['state'];
  available: string | null;
  quotaAccessible?: boolean;
  quotaUnlimited?: boolean;
  quota?: ClaudeAccountUsageSnapshot | null;
  loading?: boolean;
}

export function hasBlockingBillingSubscription(
  subscription: BillingSubscription | null | undefined,
): boolean {
  return (
    subscription != null &&
    BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES.includes(subscription.status)
  );
}

export type XdAssetPrimaryAction = 'buy-plan' | 'upgrade-plan' | 'topup';

export type XdAssetActionLayout = { primary: XdAssetPrimaryAction | null };

export function isBillingPlanChangeEligible(
  subscription: BillingSubscription | null | undefined,
): boolean {
  return (
    subscription != null &&
    subscription.status === 'ACTIVE' &&
    !subscription.cancelAtPeriodEnd &&
    subscription.effectivePlan?.offer.interval === 'MONTH' &&
    typeof subscription.provider === 'string' &&
    subscription.provider.length > 0
  );
}

function catalogOfferPurchasable(offer: BillingCatalogOffer): boolean {
  const projected =
    offer.salesState !== undefined &&
    offer.purchasable !== undefined &&
    offer.unavailableReason !== undefined;
  if (!projected) return offer.purchaseOptions.length > 0;
  return offer.purchasable === true && offer.purchaseOptions.length > 0;
}

export function canUpgradeBillingPlan(
  subscription: BillingSubscription | null | undefined,
  catalog: BillingCatalog | null,
): boolean | null {
  if (!hasBlockingBillingSubscription(subscription) || !subscription?.effectivePlan) {
    return false;
  }
  if (!isBillingPlanChangeEligible(subscription)) return false;
  if (catalog == null) return null;

  const current = subscription.effectivePlan;
  const provider = subscription.provider;
  if (!provider) return false;

  return catalog.products.some((product) => {
    if (product.kind !== 'SUBSCRIPTION') return false;
    if (product.level == null || product.level <= current.product.level) return false;
    return product.offers.some((offer) => {
      if (offer.interval !== current.offer.interval) return false;
      if (offer.code === current.offer.code) return false;
      if (!catalogOfferPurchasable(offer)) return false;
      return offer.purchaseOptions.some(
        (option) =>
          option.provider === provider && isSupportedPurchaseOption(option, 'SUBSCRIPTION'),
      );
    });
  });
}

export function resolveXdAssetActionLayout(input: {
  hasBlockingSubscription: boolean | null;
  canUpgrade: boolean | null;
}): XdAssetActionLayout {
  if (input.hasBlockingSubscription == null) return { primary: null };
  if (!input.hasBlockingSubscription) return { primary: 'buy-plan' };
  if (input.canUpgrade === true) return { primary: 'upgrade-plan' };
  if (input.canUpgrade === false) return { primary: 'topup' };
  return { primary: null };
}

export function resolveXdAssetModuleState(input: XdAssetModuleInput): ProviderAssetModuleState {
  const { billingAccessible, syncState, available } = input;
  if (input.quotaAccessible) {
    if (syncState === 'failed') return { kind: 'fault' };
    if (input.quotaUnlimited) return { kind: 'unlimited', scope: 'quota' };
    return input.quota
      ? { kind: 'quota', quota: input.quota }
      : { kind: input.loading ? 'loading' : 'unavailable', scope: 'quota' };
  }
  if (!billingAccessible) return { kind: 'hidden' };
  if (syncState === 'unsupported' || syncState === 'disabled') return { kind: 'hidden' };
  if (syncState === 'failed') return { kind: 'fault' };
  if (available === null)
    return { kind: input.loading ? 'loading' : 'unavailable', scope: 'balance' };
  return { kind: 'balance', available };
}
