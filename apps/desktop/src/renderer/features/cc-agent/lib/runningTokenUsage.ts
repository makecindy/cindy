import { formatOutputTokenRateValue } from '@/lib/turnUsageTooltip';

export function formatRunningTokenCount(tokenUsage: number): string {
  return tokenUsage >= 1000 ? `${(tokenUsage / 1000).toFixed(1)}k` : `${tokenUsage}`;
}

export function formatLiveOutputTokenRate(
  outputTokens: number,
  durationMs: number,
  generationReliable: boolean,
): string | null {
  if (!generationReliable) return null;
  return formatOutputTokenRateValue(outputTokens, durationMs);
}

export type RunningUsageMeta =
  { kind: 'rate'; rate: string } | { kind: 'tokens' } | { kind: 'none' };

export function resolveRunningUsageMeta(input: {
  outputTokens: number;
  generationDurationMs: number;
  generationReliable: boolean;
  tokenUsage: number;
  latestRate?: number | null;
}): RunningUsageMeta {
  const rate = formatLiveOutputTokenRate(
    input.outputTokens,
    input.generationDurationMs,
    input.generationReliable,
  );
  if (rate) return { kind: 'rate', rate };
  if (
    input.latestRate === 0 &&
    input.outputTokens === 0 &&
    input.generationReliable &&
    Number.isFinite(input.generationDurationMs) &&
    input.generationDurationMs > 0
  )
    return { kind: 'rate', rate: '0' };
  if (input.tokenUsage > 0) return { kind: 'tokens' };
  return { kind: 'none' };
}

export function formatRecentOutputTokenRate(rate: number): string | null {
  return rate === 0 ? '0' : formatOutputTokenRateValue(rate, 1000);
}
