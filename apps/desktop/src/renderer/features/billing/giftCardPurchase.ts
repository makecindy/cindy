import type {
  BillingCatalog,
  BillingCatalogOffer,
  BillingGiftCardPurchasePolicy,
} from '../../../shared/billing';
import { BILLING_CURRENCY, formatBillingAmount } from './money';
import { isSupportedPurchaseOption, type SupportedPurchaseOption } from './purchaseSupport';

export const GIFT_CARD_FACES = ['cindy', 'cat', 'bell', 'leap'] as const;

export type GiftCardOfferEntry =
  | {
      kind: 'fixed';
      offer: BillingCatalogOffer & { amount: string };
      purchaseOptions: SupportedPurchaseOption[];
    }
  | {
      kind: 'custom';
      offer: BillingCatalogOffer & { amount: null; minAmount: string; maxAmount: string };
      purchaseOptions: SupportedPurchaseOption[];
    };

export function giftCardOffersOf(catalog: BillingCatalog | null): GiftCardOfferEntry[] {
  if (!catalog) return [];
  const entries = catalog.products
    .filter((product) => product.kind === 'GIFT_CARD')
    .flatMap((product) =>
      product.offers.map((offer) => ({
        offer,
        purchaseOptions: offer.purchaseOptions.filter((option) =>
          isSupportedPurchaseOption(option, product.kind),
        ),
      })),
    )
    .filter((entry) =>
      entry.offer.purchasable !== false &&
      entry.purchaseOptions.length > 0 &&
      entry.offer.currency.toLowerCase() === BILLING_CURRENCY);
  const fixed: GiftCardOfferEntry[] = [];
  let custom: GiftCardOfferEntry | null = null;
  for (const { offer, purchaseOptions } of entries) {
    if (offer.amount !== null) {
      fixed.push({ kind: 'fixed', offer: { ...offer, amount: offer.amount }, purchaseOptions });
    } else if (!custom && offer.minAmount !== null && offer.maxAmount !== null) {
      custom = {
        kind: 'custom',
        offer: { ...offer, amount: null, minAmount: offer.minAmount, maxAmount: offer.maxAmount },
        purchaseOptions,
      };
    }
  }
  return custom ? [...fixed, custom] : fixed;
}

export function customGiftCardRange(
  offer: { minAmount: string; maxAmount: string },
  policy: Pick<BillingGiftCardPurchasePolicy, 'minFaceValue' | 'maxFaceValue'> | null,
): { min: string; max: string } | null {
  const pick = (a: string, b: string | null | undefined, larger: boolean) => {
    const left = cents(a);
    const right = b ? cents(b) : null;
    if (left === null || right === null) return a;
    return (larger ? right > left : right < left) ? b! : a;
  };
  const min = pick(offer.minAmount, policy?.minFaceValue, true);
  const max = pick(offer.maxAmount, policy?.maxFaceValue, false);
  const low = cents(min);
  const high = cents(max);
  if (low !== null && high !== null && low > high) return null;
  return { min, max };
}

function trimTrailingZeros(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 48) end -= 1;
  return value.slice(0, end);
}

export function parseCustomGiftCardAmount(
  input: string,
  range: { min: string; max: string },
): { amount: string } | { issue: 'empty' | 'format' | 'range' } {
  const value = input.trim();
  if (!value) return { issue: 'empty' };
  const unit = cents(value);
  if (unit === null || unit === 0n) return { issue: unit === 0n ? 'range' : 'format' };
  const min = cents(range.min);
  const max = cents(range.max);
  if (min === null || max === null || unit < min || unit > max) return { issue: 'range' };
  const whole = unit / 100n;
  const fraction = trimTrailingZeros(String(unit % 100n).padStart(2, '0'));
  return { amount: fraction ? `${whole}.${fraction}` : String(whole) };
}

function cents(amount: string): bigint | null {
  const match = /^(\d{1,12})(?:\.(\d{1,9}))?$/.exec(amount);
  if (!match) return null;
  const fraction = trimTrailingZeros(match[2] ?? '');
  if (fraction.length > 2) return null;
  return BigInt(match[1]!) * 100n + BigInt(fraction.padEnd(2, '0'));
}

export function maxGiftCardQuantity(
  policy: BillingGiftCardPurchasePolicy,
  unitAmount: string,
): number {
  let max = Math.min(policy.maxQuantityPerOrder, policy.remaining);
  if (policy.maxOrderAmount !== null) {
    const unit = cents(unitAmount);
    const cap = cents(policy.maxOrderAmount);
    if (unit === null || cap === null || unit === 0n) return 0;
    max = Math.min(max, Number(cap / unit));
  }
  return Math.max(0, max);
}

export function giftCardCheckoutLine(
  intent: { unitAmount: string; quantity: number } | null,
  order: { amount: string; quantity?: number } | null,
): { unitAmount: string; quantity: number } | null {
  if (!order) return intent;
  const quantity = order.quantity ?? 1;
  const total = cents(order.amount);
  if (total === null || !Number.isInteger(quantity) || quantity < 1) return null;
  if (intent && intent.quantity === quantity && cents(intent.unitAmount) !== null &&
    cents(intent.unitAmount)! * BigInt(quantity) === total) {
    return intent;
  }
  if (total % BigInt(quantity) !== 0n) return null;
  const unit = total / BigInt(quantity);
  const fraction = trimTrailingZeros(String(unit % 100n).padStart(2, '0'));
  return { unitAmount: fraction ? `${unit / 100n}.${fraction}` : String(unit / 100n), quantity };
}

export function giftCardOrderTotal(unitAmount: string, quantity: number): string {
  const unit = cents(unitAmount);
  if (unit === null) return unitAmount;
  const total = unit * BigInt(quantity);
  const whole = total / 100n;
  const fraction = total % 100n;
  return fraction === 0n ? String(whole) : `${whole}.${String(fraction).padStart(2, '0')}`;
}

export function defaultGiftCardSender(name: string | null | undefined, maxLength: number): string {
  const value = name?.trim() ?? '';
  if (!value || value.includes('@')) return '';
  return value.length <= maxLength ? value : '';
}

export function formatGiftCardAmount(amount: string, currency: string, locale?: string): string {
  const whole = /^(\d+)(?:\.0+)?$/.exec(amount.trim());
  if (!whole) return formatBillingAmount(amount, currency, locale);
  try {
    const normalized = currency.toUpperCase();
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: normalized,
      ...(normalized === 'USD' ? { currencyDisplay: 'narrowSymbol' as const } : {}),
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(Number(whole[1]));
  } catch {
    return formatBillingAmount(amount, currency, locale);
  }
}
