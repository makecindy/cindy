import { quotaLevelFromRemaining, type QuotaLevel } from '@cindy/maker-shared/quota-level';

export { averageRemainingPercent, tightestRemainingPercent } from '@cindy/maker-shared/mixed-balance';

export function remainingQuotaLevel(remainingPercent: number): QuotaLevel {
  return quotaLevelFromRemaining(remainingPercent);
}
