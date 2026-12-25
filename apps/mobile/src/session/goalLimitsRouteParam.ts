import type { MobileGoalLimitsInput } from '@cindy/maker-shared/device-link-contract';

const isFinitePositiveInteger = (v: unknown): boolean =>
  typeof v === 'number' && Number.isInteger(v) && v > 0;

export function parseGoalLimitsRouteParam(
  raw: string | null | undefined,
): MobileGoalLimitsInput | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const keys = ['maxTurns', 'budgetTokens', 'noProgressLimit'] as const;
  if (!keys.some((key) => key in record)) return undefined;
  for (const key of keys) {
    const v = record[key];
    if (v !== undefined && v !== null && !isFinitePositiveInteger(v)) return undefined;
  }
  return {
    maxTurns: (record.maxTurns as number | null | undefined) ?? null,
    budgetTokens: (record.budgetTokens as number | null | undefined) ?? null,
    noProgressLimit: (record.noProgressLimit as number | null | undefined) ?? null,
  };
}
