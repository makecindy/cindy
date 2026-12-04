import type {
  VoiceConductorCostEstimate,
  VoiceConductorTokenSummary,
} from './types.js';

/** Reference USD -> CNY conversion used solely for comparable benchmark estimates. */
export const BENCHMARK_USD_TO_CNY = 7.0;

export type RealtimePricingProfile = {
  key: string;
  sourceLabel: string;
  /** Per 1M tokens in USD. */
  inputTextPer1M: number;
  cachedTextPer1M: number;
  inputAudioPer1M: number;
  cachedAudioPer1M: number;
  outputTextPer1M: number;
  outputAudioPer1M: number;
};

const PRICING_PROFILES: readonly {
  match: RegExp;
  profile: RealtimePricingProfile;
}[] = [
  {
    match: /(?:^|\/)(?:cindy\/realtime(?::gpt)?|gpt-realtime-(?:2(?:\.1)?-)?mini(?:-\d{4}-\d{2}-\d{2})?)(?:\s|$)/i,
    profile: {
      key: 'openai-gpt-realtime-mini',
      sourceLabel: 'OpenAI GPT Realtime Mini ($0.6/$0.06/$10/$0.3/$2.4/$20)',
      inputTextPer1M: 0.6,
      cachedTextPer1M: 0.06,
      inputAudioPer1M: 10.0,
      cachedAudioPer1M: 0.3,
      outputTextPer1M: 2.4,
      outputAudioPer1M: 20.0,
    },
  },
  {
    match: /(?:^|\/)(?:cindy\/realtime-pro(?::gpt)?|gpt-realtime(?:-(?:2(?:\.1)?|\d{4}-\d{2}-\d{2}))?)(?:\s|$)/i,
    profile: {
      key: 'openai-gpt-realtime-pro',
      sourceLabel: 'OpenAI GPT Realtime ($4/$0.4/$32/$0.4/$16/$64)',
      inputTextPer1M: 4.0,
      cachedTextPer1M: 0.4,
      inputAudioPer1M: 32.0,
      cachedAudioPer1M: 0.4,
      outputTextPer1M: 16.0,
      outputAudioPer1M: 64.0,
    },
  },
  {
    match: /(?:^|\/)(?:cindy\/realtime-beta-pro|cindy\/realtime-pro:qwen|qwen.*realtime.*plus)/i,
    profile: {
      key: 'qwen-audio-3.1-realtime-plus',
      sourceLabel: 'Qwen Audio 3.1 Realtime Plus (¥5/¥40 text, ¥40/¥150 audio)',
      inputTextPer1M: 5 / BENCHMARK_USD_TO_CNY,
      cachedTextPer1M: 5 / BENCHMARK_USD_TO_CNY,
      inputAudioPer1M: 40 / BENCHMARK_USD_TO_CNY,
      cachedAudioPer1M: 40 / BENCHMARK_USD_TO_CNY,
      outputTextPer1M: 40 / BENCHMARK_USD_TO_CNY,
      outputAudioPer1M: 150 / BENCHMARK_USD_TO_CNY,
    },
  },
  {
    match: /(?:^|\/)(?:cindy\/realtime-beta(?:\s|$)|cindy\/realtime:qwen(?:\s|$)|qwen.*realtime.*flash)/i,
    profile: {
      key: 'qwen-audio-3.1-realtime-flash',
      sourceLabel: 'Qwen Audio 3.1 Realtime Flash (¥1/¥8 text, ¥15/¥70 audio)',
      inputTextPer1M: 1 / BENCHMARK_USD_TO_CNY,
      cachedTextPer1M: 1 / BENCHMARK_USD_TO_CNY,
      inputAudioPer1M: 15 / BENCHMARK_USD_TO_CNY,
      cachedAudioPer1M: 15 / BENCHMARK_USD_TO_CNY,
      outputTextPer1M: 8 / BENCHMARK_USD_TO_CNY,
      outputAudioPer1M: 70 / BENCHMARK_USD_TO_CNY,
    },
  },
  {
    match: /gemini.*live/i,
    profile: {
      key: 'gemini-live-reference',
      sourceLabel: 'Gemini Live ref ($0.75/$0.19/$3/$0.75/$4.5/$12)',
      inputTextPer1M: 0.75,
      cachedTextPer1M: 0.1875,
      inputAudioPer1M: 3.0,
      cachedAudioPer1M: 0.75,
      outputTextPer1M: 4.5,
      outputAudioPer1M: 12.0,
    },
  },
];

export function resolveRealtimePricingProfile(
  modelId: string,
  serverModel?: string,
): RealtimePricingProfile | null {
  const candidates = [serverModel, modelId].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  for (const candidate of candidates) {
    const normalized = candidate.trim();
    for (const entry of PRICING_PROFILES) {
      if (entry.match.test(normalized)) {
        return entry.profile;
      }
    }
  }
  return null;
}

function roundUsd(value: number): number {
  return Math.round(value * 100_000) / 100_000;
}

function roundCny(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Estimate actual benchmark run cost + projected 5-minute / 10-minute active
 * voice call cost using the model's observed prompt cache hit rate.
 *
 * Workload model for active call projection (per 5 minutes):
 * - 10 interactive turns (~30s/turn average)
 * - ~4,000 text context tokens/turn (system + snapshots + rolling turns = 40,000 text input tokens),
 *   split into cached vs uncached using the model's observed `finalCacheHitPct`
 * - ~150s cumulative user speech input (~1,500 audio input tokens at ~10 tok/s, growing context ~4,500 audio tokens)
 * - ~90s assistant spoken output (~1,800 output audio tokens at ~20 tok/s) + ~600 output text/transcript tokens
 */
export function estimateVoiceConductorCost(
  modelId: string,
  tokens: VoiceConductorTokenSummary,
  serverModel?: string,
): VoiceConductorCostEstimate | undefined {
  const profile = resolveRealtimePricingProfile(modelId, serverModel);
  if (!profile) return undefined;

  const hasTextAudioSplit =
    tokens.totalInputTextTokens > 0 ||
    tokens.totalInputAudioTokens > 0 ||
    tokens.totalOutputTextTokens > 0 ||
    tokens.totalOutputAudioTokens > 0;

  let runUsd = 0;
  if (hasTextAudioSplit) {
    const cachedText = Math.min(tokens.totalCachedTextTokens, tokens.totalInputTextTokens);
    const cachedAudio = Math.min(tokens.totalCachedAudioTokens, tokens.totalInputAudioTokens);
    // Some providers report total cached_tokens without splitting cached text vs audio.
    const unattributedCached = Math.max(0, tokens.totalCachedTokens - cachedText - cachedAudio);
    const extraCachedText = Math.min(unattributedCached, Math.max(0, tokens.totalInputTextTokens - cachedText));
    const extraCachedAudio = Math.min(
      Math.max(0, unattributedCached - extraCachedText),
      Math.max(0, tokens.totalInputAudioTokens - cachedAudio),
    );
    const totalCachedText = cachedText + extraCachedText;
    const totalCachedAudio = cachedAudio + extraCachedAudio;
    const uncachedText = Math.max(0, tokens.totalInputTextTokens - totalCachedText);
    const uncachedAudio = Math.max(0, tokens.totalInputAudioTokens - totalCachedAudio);

    runUsd =
      (uncachedText * profile.inputTextPer1M +
        totalCachedText * profile.cachedTextPer1M +
        uncachedAudio * profile.inputAudioPer1M +
        totalCachedAudio * profile.cachedAudioPer1M +
        tokens.totalOutputTextTokens * profile.outputTextPer1M +
        tokens.totalOutputAudioTokens * profile.outputAudioPer1M) /
      1_000_000;
  } else if (tokens.totalInputTokens > 0 || tokens.totalOutputTokens > 0) {
    const cached = Math.min(tokens.totalCachedTokens, tokens.totalInputTokens);
    const uncached = Math.max(0, tokens.totalInputTokens - cached);
    // Conservative fallback when provider omits modality details: input=text, output=audio.
    runUsd =
      (uncached * profile.inputTextPer1M +
        cached * profile.cachedTextPer1M +
        tokens.totalOutputTokens * profile.outputAudioPer1M) /
      1_000_000;
  }

  const cacheRatio =
    typeof tokens.finalCacheHitPct === 'number'
      ? Math.max(0, Math.min(1, tokens.finalCacheHitPct / 100))
      : 0;

  // 5-minute interactive call projection
  const proj5TextIn = 40_000;
  const proj5CachedText = proj5TextIn * cacheRatio;
  const proj5UncachedText = proj5TextIn - proj5CachedText;
  const proj5AudioIn = 4_500;
  const proj5CachedAudio = proj5AudioIn * cacheRatio * 0.6;
  const proj5UncachedAudio = proj5AudioIn - proj5CachedAudio;
  const proj5OutText = 600;
  const proj5OutAudio = 1_800;

  const projected5MinUsd =
    (proj5UncachedText * profile.inputTextPer1M +
      proj5CachedText * profile.cachedTextPer1M +
      proj5UncachedAudio * profile.inputAudioPer1M +
      proj5CachedAudio * profile.cachedAudioPer1M +
      proj5OutText * profile.outputTextPer1M +
      proj5OutAudio * profile.outputAudioPer1M) /
    1_000_000;

  // 10-minute call has ~2.15x input context accumulation vs 5-minute call.
  const projected10MinUsd = projected5MinUsd * 2.15;

  return {
    pricingKey: profile.key,
    sourceLabel: profile.sourceLabel,
    runUsd: roundUsd(runUsd),
    runCny: roundCny(runUsd * BENCHMARK_USD_TO_CNY),
    projected5MinUsd: roundUsd(projected5MinUsd),
    projected5MinCny: roundCny(projected5MinUsd * BENCHMARK_USD_TO_CNY),
    projected10MinUsd: roundUsd(projected10MinUsd),
    projected10MinCny: roundCny(projected10MinUsd * BENCHMARK_USD_TO_CNY),
    assumedCacheHitPct: Math.round(cacheRatio * 1000) / 10,
  };
}
