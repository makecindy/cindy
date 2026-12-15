import type { ModelDisplayPricing, SummaryQuote } from '@cindy/model-providers';

export function displayPricingComponent(component: string | undefined) {
  return component === 'text' || component === 'image' || component === 'audio' || component === 'video'
    ? component
    : undefined;
}

export function displayPricingAmount(
  item: Pick<SummaryQuote, 'price' | 'maxPrice'>,
  currency: 'CNY' | 'USD',
  costDiscount: number | undefined,
  locale: string,
): { current: string; original?: string; free: boolean } {
  const discount =
    typeof costDiscount === 'number' &&
    Number.isFinite(costDiscount) &&
    costDiscount >= 0 &&
    costDiscount <= 1
      ? costDiscount
      : 0;
  const amount = item.price * (1 - discount);
  const number = new Intl.NumberFormat(locale, {
    maximumSignificantDigits: 8,
    useGrouping: false,
  });
  const symbol = currency === 'CNY' ? '¥' : '$';
  const money = (value: number) => `${symbol}${number.format(value)}`;
  const upper = item.maxPrice ?? item.price;
  const range = (low: number, high: number) => {
    if (low === high) return money(low);
    let lowText = number.format(low);
    let highText = number.format(high);
    for (let digits = 9; lowText === highText && digits <= 17; digits++) {
      const precise = new Intl.NumberFormat(locale, {
        maximumSignificantDigits: digits,
        useGrouping: false,
      });
      lowText = precise.format(low);
      highText = precise.format(high);
    }
    return `${symbol}${lowText}–${symbol}${highText}`;
  };
  return {
    current: range(amount, upper * (1 - discount)),
    ...(discount > 0 && upper > 0 ? { original: range(item.price, upper) } : {}),
    free: upper === 0 || discount === 1,
  };
}

export function displayPricingQuantity(quantity: number, locale: string, million: string): string {
  if (quantity === 1) return '';
  if (quantity === 1_000_000) return million;
  return new Intl.NumberFormat(locale, { maximumSignificantDigits: 12 }).format(quantity);
}

export function isDisplayPricingTableRedundant(pricing: ModelDisplayPricing): boolean {
  if (!pricing.summary || pricing.notes?.length) return false;
  const unmatched = Object.values(pricing.summary).flat();
  if (pricing.items.length !== unmatched.length) return false;
  for (const item of pricing.items) {
    if (item.tier || (item.priceType && item.priceType !== 'exact')) return false;
    const index = unmatched.findIndex(quote =>
      quote.unit === item.unit && quote.quantity === item.quantity && quote.price === item.price &&
      quote.maxPrice === undefined && !quote.tier,
    );
    if (index === -1) return false;
    unmatched.splice(index, 1);
  }
  return true;
}

export function displayPricingDenominator(quantity: string, unit: string, locale: string): string {
  if (!quantity) return `/ ${unit}`;
  const join = /^(zh|ja)(-|$)/i.test(locale) && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(unit);
  return `/ ${quantity}${join ? '' : ' '}${unit}`;
}
