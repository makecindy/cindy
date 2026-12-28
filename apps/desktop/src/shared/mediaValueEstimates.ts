import { normalizeRegionalMoney, type RegionalMoney } from './regionalMoney.js';

export const MEDIA_VALUE_ESTIMATES_KEY = 'mediaValueEstimates';
export const MEDIA_VALUE_DETAILS_KEY = 'mediaValueDetails';

export function mediaValueEstimates(value: unknown): RegionalMoney[] {
  const raw = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? (value as Record<string, unknown>)[MEDIA_VALUE_ESTIMATES_KEY]
      : undefined;
  return Array.isArray(raw)
    ? raw.map(normalizeRegionalMoney).filter((money): money is RegionalMoney =>
        money?.kind === 'value-estimate' && money.amount > 0)
    : [];
}
