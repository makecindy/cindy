import { useMemo } from 'react';

import {
  addCompatibleRegionalMoney,
  DEFAULT_USAGE_CURRENCY,
  type RegionalMoney,
} from '../../shared/regionalMoney';
import { useSessionEstimatedAmounts } from './useSessionEstimatedValue';
import { useSessionSpend } from './useSessionSpend';

export interface SessionUsageMoney {
  actualMoney: RegionalMoney | null;
  estimatedValueMoney: RegionalMoney | null;
  totalMoney: RegionalMoney | null;
  actualAmounts?: RegionalMoney[];
  estimatedAmounts?: RegionalMoney[];
}

export function combineSessionUsageMoney(
  actualMoney: RegionalMoney | null,
  estimatedValueMoney: RegionalMoney | null,
): SessionUsageMoney {
  const legacyCurrency = actualMoney?.currency ?? DEFAULT_USAGE_CURRENCY;
  const displayedEstimate =
    estimatedValueMoney?.estimateReasons?.includes('legacy-usd') &&
    estimatedValueMoney.currency !== legacyCurrency
      ? null
      : estimatedValueMoney;
  const values = [actualMoney, displayedEstimate].filter((money): money is RegionalMoney =>
    Boolean(money && money.amount > 0),
  );
  const currency = values[0]?.currency;
  return {
    actualMoney,
    estimatedValueMoney: displayedEstimate,
    totalMoney:
      currency && values.every((money) => money.currency === currency)
        ? addCompatibleRegionalMoney(values, currency)
        : null,
  };
}

export function useSessionUsageMoney(
  sessionId: string | undefined,
  initialMoney: RegionalMoney | null | undefined,
  initialCostUsd: number | null | undefined,
  initialUsdApproximate = false,
): SessionUsageMoney {
  const actualAmounts = useSessionSpend(sessionId, initialMoney, initialCostUsd, initialUsdApproximate);
  const estimates = useSessionEstimatedAmounts(sessionId, Boolean(sessionId));
  return useMemo(() => {
    const actual = actualAmounts[0] ?? null;
    const estimatedAmounts = estimates.filter(money => combineSessionUsageMoney(actual, money).estimatedValueMoney);
    const result = combineSessionUsageMoney(actual, estimatedAmounts[0] ?? null);
    return {
      ...result,
      actualAmounts,
      estimatedAmounts,
      totalMoney: actualAmounts.length > 1 || estimatedAmounts.length > 1 ? null : result.totalMoney,
    };
  }, [actualAmounts, estimates]);
}
