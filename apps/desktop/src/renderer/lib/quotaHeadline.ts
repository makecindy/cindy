import { quotaLevelFromRemaining, type QuotaLevel } from '@cindy/maker-shared/quota-level';

export { averageRemainingPercent, tightestRemainingPercent } from '@cindy/maker-shared/mixed-balance';

export function remainingPercentLabel(value: number): number | '<1' {
  return value > 0 && value < 1 ? '<1' : Math.round(value);
}

export function remainingQuotaLevel(remainingPercent: number): QuotaLevel {
  return quotaLevelFromRemaining(remainingPercent);
}
