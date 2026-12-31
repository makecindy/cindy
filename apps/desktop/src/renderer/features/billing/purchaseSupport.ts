import type { BillingCatalogProduct, BillingPurchaseOption } from '../../../shared/billing';

export type SupportedBillingProvider = 'alipay' | 'stripe' | 'wechat_pay';

export type SupportedPurchaseOption = BillingPurchaseOption & {
  provider: SupportedBillingProvider;
};

export const SUPPORTED_BILLING_PROVIDERS = new Set<SupportedBillingProvider>(['alipay', 'stripe', 'wechat_pay']);

const SUPPORTED_PAYMENT_ACTIONS = new Set<BillingPurchaseOption['paymentAction']>([
  'QR_CODE',
  'REDIRECT',
]);

const SUPPORTED_SUBSCRIPTION_CAPABILITIES = new Set<BillingPurchaseOption['capability']>([
  'MERCHANT_INITIATED_MANDATE',
  'PROVIDER_MANAGED_SUBSCRIPTION',
]);

export function isSupportedBillingProvider(
  provider: string | undefined,
): provider is SupportedBillingProvider {
  return (
    typeof provider === 'string' &&
    SUPPORTED_BILLING_PROVIDERS.has(provider as SupportedBillingProvider)
  );
}

export function isSupportedPurchaseOption(
  option: BillingPurchaseOption,
  productKind: BillingCatalogProduct['kind'],
): option is SupportedPurchaseOption {
  if (!isSupportedBillingProvider(option.provider)) return false;
  if (!SUPPORTED_PAYMENT_ACTIONS.has(option.paymentAction)) return false;
  return productKind === 'SUBSCRIPTION'
    ? SUPPORTED_SUBSCRIPTION_CAPABILITIES.has(option.capability)
    : option.capability === 'ONE_TIME_PAYMENT';
}
