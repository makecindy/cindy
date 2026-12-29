import { sumUsageAmounts, supplementalConversationAmounts } from '@cindy/maker-shared/usage-cost-details';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

import { CURRENT_CINDY_REGION } from './brandRegion.js';
import { usdToCnyRate } from './usdCnyRate.js';

export type MoneyCurrency = 'CNY' | 'USD';
export type MoneyKind = 'actual-cost' | 'value-estimate';
export type PriceVariant = 'standard' | 'priority' | 'fast' | 'batch' | 'ultrafast';
export type MoneyEstimateReason =
  'fixed-fx' | 'legacy-usd' | 'subscription-value' | 'reference-price' | 'inferred-currency';

export interface RegionalMoney {
  amount: number;
  currency: MoneyCurrency;
  approximate: boolean;
  kind: MoneyKind;
  estimateReasons?: MoneyEstimateReason[];
}

import type { ModelTimeOfUseSchedule } from './deepseekTimeOfUse.js';

export interface ModelTimeOfUseTariff {
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok?: number;
  cacheCreatePerMtok?: number;
  cacheCreate1hPerMtok?: number;
}

export interface ModelPriceTimeOfUse {
  schedule: ModelTimeOfUseSchedule;
  offPeak: ModelTimeOfUseTariff;
}

export interface ModelPriceQuote {
  providerId: string;
  modelId: string;
  currency: MoneyCurrency;
  source:
    | 'gateway'
    | 'provider-reference'
    | 'subscription-reference'
    | 'user-override';
  approximate: boolean;
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok?: number;
  cacheCreatePerMtok?: number;
  cacheCreate1hPerMtok?: number;
  priority?: {
    inputPerMtok?: number;
    outputPerMtok?: number;
    cacheReadPerMtok?: number;
    cacheCreatePerMtok?: number;
    cacheCreate1hPerMtok?: number;
    inputTokenPriceBands?: ModelPriceQuote['inputTokenPriceBands'];
  };
  inputTokenPriceBands?: Array<{
    minInputTokens: number;
    maxInputTokens?: number;
    inputPerMtok?: number;
    outputPerMtok?: number;
    cacheReadPerMtok?: number;
    cacheCreatePerMtok?: number;
    cacheCreate1hPerMtok?: number;
  }>;
  timeOfUse?: ModelPriceTimeOfUse;
  costDiscount?: number;
  currencyInferred?: boolean;
}

export type ModelPricingCatalog = Record<string, Record<string, ModelPriceQuote>>;

export const LEGACY_USD_TO_CNY_FIXED_RATE = 6.7;

export function gatewayCurrencyForRegion(region: CindyRegion): MoneyCurrency {
  return region === 'global' ? 'USD' : 'CNY';
}

export const DEFAULT_USAGE_CURRENCY: MoneyCurrency = gatewayCurrencyForRegion(CURRENT_CINDY_REGION);

function assertAmount(amount: number): void {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`invalid non-negative money amount: ${String(amount)}`);
  }
}

function uniqueReasons(
  reasons: ReadonlyArray<MoneyEstimateReason | undefined>,
): MoneyEstimateReason[] | undefined {
  const out = [...new Set(reasons.filter((reason): reason is MoneyEstimateReason => !!reason))];
  return out.length > 0 ? out : undefined;
}

export function gatewayCurrency(region: CindyRegion): MoneyCurrency {
  return gatewayCurrencyForRegion(region);
}

export function zeroUsageMoney(kind: MoneyKind = 'actual-cost'): RegionalMoney {
  return {
    amount: 0,
    currency: DEFAULT_USAGE_CURRENCY,
    approximate: kind === 'value-estimate',
    kind,
    ...(kind === 'value-estimate' ? { estimateReasons: ['subscription-value'] } : {}),
  };
}

export function usdMoney(
  amountUsd: number,
  kind: MoneyKind = 'actual-cost',
  reason?: MoneyEstimateReason,
): RegionalMoney {
  assertAmount(amountUsd);
  const approximate = kind === 'value-estimate';
  const estimateReasons = approximate ? uniqueReasons([reason, 'subscription-value']) : undefined;
  return {
    amount: amountUsd,
    currency: 'USD',
    approximate,
    kind,
    ...(estimateReasons ? { estimateReasons } : {}),
  };
}

export function legacyUsdMoney(amountUsd: number, isEstimate = false): RegionalMoney {
  return { ...usdMoney(amountUsd), ...(isEstimate && { approximate: true, kind: 'value-estimate' }) };
}

export function aggregateDisplayCurrency(
  currencies: Iterable<MoneyCurrency>,
  emptyCurrency: MoneyCurrency,
): MoneyCurrency {
  const unique = new Set(currencies);
  if (unique.size === 0) return emptyCurrency;
  if (unique.size === 1) return unique.values().next().value as MoneyCurrency;
  return 'USD';
}

export function convertMoneyForDisplay(
  money: RegionalMoney,
  targetCurrency: MoneyCurrency,
  rate: number = usdToCnyRate(),
): RegionalMoney {
  assertAmount(money.amount);
  if (money.currency === targetCurrency) return money;
  if (money.amount === 0) {
    return { ...money, currency: targetCurrency };
  }
  const amount =
    targetCurrency === 'CNY'
      ? money.amount * rate
      : money.amount / rate;
  return {
    ...money,
    amount,
    currency: targetCurrency,
    approximate: true,
    estimateReasons: uniqueReasons([...(money.estimateReasons ?? []), 'fixed-fx']),
  };
}

export function gatewayMoney(
  amount: number,
  currency: MoneyCurrency = DEFAULT_USAGE_CURRENCY,
  kind: MoneyKind = 'actual-cost',
): RegionalMoney {
  assertAmount(amount);
  const approximate = kind === 'value-estimate';
  return {
    amount,
    currency,
    approximate,
    kind,
    ...(approximate ? { estimateReasons: ['subscription-value'] } : {}),
  };
}

export function addRegionalMoney(values: readonly RegionalMoney[]): RegionalMoney {
  if (values.length === 0) throw new Error('cannot add an empty money list');
  const currency = values[0].currency;
  if (values.some((value) => value.currency !== currency)) {
    throw new Error('cannot add money with different currencies');
  }
  for (const value of values) assertAmount(value.amount);
  const approximate = values.some((value) => value.approximate);
  const estimateReasons = uniqueReasons(values.flatMap((value) => value.estimateReasons ?? []));
  return {
    amount: values.reduce((sum, value) => sum + value.amount, 0),
    currency,
    approximate,
    kind: values.some((value) => value.kind === 'actual-cost') ? 'actual-cost' : 'value-estimate',
    ...(estimateReasons ? { estimateReasons } : {}),
  };
}

export function sessionSpendAmounts(usd: number, tagged?: RegionalMoney, usdApproximate = false): {
  totalMoney: RegionalMoney;
  totalCostUsd?: number;
  totalCostUsdIsApproximate?: boolean;
} {
  const dollars = { ...legacyUsdMoney(usd), approximate: usdApproximate };
  if (!tagged || (usd > 0 && tagged.amount === 0)) return {totalMoney: dollars, totalCostUsd: usd};
  if (tagged.currency === 'USD') {
    const totalMoney = usd > 0 ? addRegionalMoney([dollars, tagged]) : tagged;
    return {totalMoney, totalCostUsd: totalMoney.amount};
  }
  return usd > 0 ? {totalMoney: tagged, totalCostUsd: usd, ...(usdApproximate && { totalCostUsdIsApproximate: true })} : {totalMoney: tagged};
}

export function mixedEstimateAmounts(values: readonly RegionalMoney[]): { estimatedValueAmounts?: RegionalMoney[] } {
  const amounts = sumMoneyByCurrency(values.filter(value => value.amount > 0));
  return amounts.length > 1 ? { estimatedValueAmounts: amounts } : {};
}

export function sumMoneyByCurrency(values: readonly RegionalMoney[]): RegionalMoney[] {
  const buckets = new Map<MoneyCurrency, RegionalMoney[]>();
  for (const value of values) {
    const bucket = buckets.get(value.currency);
    if (bucket) bucket.push(value);
    else buckets.set(value.currency, [value]);
  }
  return Array.from(buckets.values(), addRegionalMoney);
}

export function addCompatibleRegionalMoney(
  values: readonly RegionalMoney[],
  preferredCurrency: MoneyCurrency = DEFAULT_USAGE_CURRENCY,
): RegionalMoney | null {
  if (values.length === 0) return null;
  const actualValues = values.filter((value) => value.kind === 'actual-cost');
  const currencyCandidates = actualValues.length > 0 ? actualValues : values;
  const currency =
    currencyCandidates.find((value) => value.currency === preferredCurrency)?.currency ??
    currencyCandidates[0].currency;
  const compatible = values.filter((value) => value.currency === currency);
  return compatible.length > 0 ? addRegionalMoney(compatible) : null;
}

export function userRoundCostProjection(
  prior: { money: RegionalMoney | null; hasEstimatedValue: boolean; amounts?: RegionalMoney[]; conversationAmounts?: RegionalMoney[] },
  current: RegionalMoney | null,
  details: unknown,
) {
  const supplemental = supplementalConversationAmounts({ turnCost: current, turnUsageDetails: details });
  const segment = current ? [current, ...supplemental] : supplemental;
  const primary = addCompatibleRegionalMoney([...(prior.money ? [prior.money] : []), ...segment], current?.currency);
  if (!primary) return null;
  const priorDisplay = prior.money && prior.hasEstimatedValue
    ? { ...prior.money, kind: 'value-estimate' as const } : prior.money;
  const amounts = sumUsageAmounts([...(prior.amounts ?? (priorDisplay ? [priorDisplay] : [])), ...segment]);
  const selected = amounts.find(value => value.currency === primary.currency) ?? primary;
  return {
    money: { ...primary, amount: selected.amount, approximate: selected.approximate || primary.approximate },
    isEstimate: selected.kind === 'value-estimate',
    ...(amounts.length > 1 && { userTurnAmounts: amounts }),
    ...(prior.conversationAmounts && { userTurnConversationAmounts: sumUsageAmounts([...prior.conversationAmounts, ...segment]) }),
  };
}

export function asValueEstimateMoney(money: RegionalMoney): RegionalMoney {
  assertAmount(money.amount);
  return {
    ...money,
    approximate: true,
    kind: 'value-estimate',
    estimateReasons: uniqueReasons([...(money.estimateReasons ?? []), 'subscription-value']),
  };
}

export function normalizeRegionalMoney(value: unknown): RegionalMoney | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Partial<RegionalMoney>;
  if (
    !isNonNegativeAmount(raw.amount) ||
    (raw.currency !== 'CNY' && raw.currency !== 'USD') ||
    typeof raw.approximate !== 'boolean' ||
    (raw.kind !== 'actual-cost' && raw.kind !== 'value-estimate')
  ) {
    return undefined;
  }
  const estimateReasons = Array.isArray(raw.estimateReasons)
    ? uniqueReasons(
        raw.estimateReasons.filter(
          (reason): reason is MoneyEstimateReason =>
            reason === 'fixed-fx' ||
            reason === 'legacy-usd' ||
            reason === 'subscription-value' ||
            reason === 'reference-price' ||
            reason === 'inferred-currency',
        ),
      )
    : undefined;
  return {
    amount: raw.amount,
    currency: raw.currency,
    approximate: raw.approximate,
    kind: raw.kind,
    ...(estimateReasons ? { estimateReasons } : {}),
  };
}

function isNonNegativeAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
