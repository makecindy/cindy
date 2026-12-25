import type { TurnUsageDetails } from './turnUsageDetails';

export interface CodexSubscriptionValuePrice {
  inputUsdPerMtok: number;
  outputUsdPerMtok: number;
  cacheReadUsdPerMtok?: number;
  cacheCreateUsdPerMtok?: number;
}

const PERSISTED_CODEX_ESTIMATE_PRICING: Record<string, CodexSubscriptionValuePrice> = {
  'gpt-5.6-sol': { inputUsdPerMtok: 5, cacheReadUsdPerMtok: 0.5, cacheCreateUsdPerMtok: 6.25, outputUsdPerMtok: 30 },
  'gpt-5.6-terra': { inputUsdPerMtok: 2.5, cacheReadUsdPerMtok: 0.25, cacheCreateUsdPerMtok: 3.125, outputUsdPerMtok: 15 },
  'gpt-5.6-luna': { inputUsdPerMtok: 1, cacheReadUsdPerMtok: 0.1, cacheCreateUsdPerMtok: 1.25, outputUsdPerMtok: 6 },
  'gpt-5.5': { inputUsdPerMtok: 5, cacheReadUsdPerMtok: 0.5, outputUsdPerMtok: 30 },
  'gpt-5.4': { inputUsdPerMtok: 2.5, cacheReadUsdPerMtok: 0.25, outputUsdPerMtok: 15 },
  'gpt-5.4-mini': { inputUsdPerMtok: 0.75, cacheReadUsdPerMtok: 0.075, outputUsdPerMtok: 4.5 },
};

const LEGACY_CODEX_SUBSCRIPTION_VALUE_PRICING: Record<string, CodexSubscriptionValuePrice> = {
  'gpt-5.5': { inputUsdPerMtok: 2, outputUsdPerMtok: 8 },
  'gpt-5.4': { inputUsdPerMtok: 2, outputUsdPerMtok: 8 },
  'gpt-5.4-mini': { inputUsdPerMtok: 0.75, outputUsdPerMtok: 4.5 },
};

export function normalizeCodexSubscriptionValueModelId(model: string | null | undefined): string {
  const trimmed = (model ?? '').trim();
  if (!trimmed) return 'unknown';
  return trimmed.replace(/\[[^\]]*\]\s*$/, '').trim() || 'unknown';
}

export function estimateCodexSubscriptionValueFromTurnUsage(
  details: TurnUsageDetails | null | undefined,
  modelOverride?: string | null,
): number | null {
  if (!details) return null;
  const detailsModel = normalizeCodexSubscriptionValueModelId(details.model);
  const model = detailsModel !== 'unknown'
    ? detailsModel
    : normalizeCodexSubscriptionValueModelId(modelOverride);
  const price = PERSISTED_CODEX_ESTIMATE_PRICING[model];
  if (!price) return null;
  const inputTokens = Math.max(0, details.inputTokens || 0);
  const outputTokens = Math.max(0, details.outputTokens || 0);
  const cacheReadTokens = Math.max(0, details.cacheReadTokens || 0);
  const cacheCreateTokens = Math.max(0, details.cacheCreateTokens || 0);
  if (inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens <= 0) return null;
  const cacheReadPrice = price.cacheReadUsdPerMtok ?? price.inputUsdPerMtok;
  const cacheCreatePrice = price.cacheCreateUsdPerMtok ?? price.inputUsdPerMtok;
  return (
    (inputTokens * price.inputUsdPerMtok +
      outputTokens * price.outputUsdPerMtok +
      cacheReadTokens * cacheReadPrice +
      cacheCreateTokens * cacheCreatePrice) /
    1e6
  );
}

export function resolveStaleCodexSubscriptionValueEstimate(
  rawCostUsd: number,
  details: TurnUsageDetails | null | undefined,
  modelOverride?: string | null,
): number | null {
  if (!Number.isFinite(rawCostUsd) || rawCostUsd <= 0 || !details) return null;
  const detailsModel = normalizeCodexSubscriptionValueModelId(details.model);
  const model = detailsModel !== 'unknown'
    ? detailsModel
    : normalizeCodexSubscriptionValueModelId(modelOverride);
  const price = PERSISTED_CODEX_ESTIMATE_PRICING[model];
  if (!price) return null;

  const inputTokens = Math.max(0, details.inputTokens || 0);
  const outputTokens = Math.max(0, details.outputTokens || 0);
  const cacheReadTokens = Math.max(0, details.cacheReadTokens || 0);
  const cacheCreateTokens = Math.max(0, details.cacheCreateTokens || 0);
  if (cacheReadTokens + cacheCreateTokens <= 0) return null;

  const corrected = estimateCodexSubscriptionValueFromTurnUsage(details, model);
  if (corrected == null || !Number.isFinite(corrected) || corrected <= 0) return null;

  const candidatePrices = [price, LEGACY_CODEX_SUBSCRIPTION_VALUE_PRICING[model]].filter(
    (candidatePrice): candidatePrice is CodexSubscriptionValuePrice => Boolean(candidatePrice),
  );
  for (const candidatePrice of candidatePrices) {
    const oldFullCacheEstimate = (
      inputTokens * candidatePrice.inputUsdPerMtok +
      outputTokens * candidatePrice.outputUsdPerMtok +
      cacheReadTokens * candidatePrice.inputUsdPerMtok +
      cacheCreateTokens * candidatePrice.inputUsdPerMtok
    ) / 1e6;
    if (!Number.isFinite(oldFullCacheEstimate) || oldFullCacheEstimate <= corrected) continue;

    const tolerance = Math.max(0.000001, oldFullCacheEstimate * 0.001);
    if (Math.abs(rawCostUsd - oldFullCacheEstimate) <= tolerance) return corrected;
  }
  return null;
}
