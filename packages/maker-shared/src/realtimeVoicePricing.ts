export type CindyRealtimeTier = 'standard' | 'pro';
export type CindyRealtimeCurrency = 'CNY' | 'USD';

export interface CindyRealtimePerMinuteEstimate {
  readonly currency: CindyRealtimeCurrency;
  readonly min: number;
  readonly max: number;
  /** Formatted estimated cost range per minute without unit, e.g. "$0.02–$0.05" or "¥0.15–¥0.35". */
  readonly rangeLabel: string;
  readonly source: 'live' | 'fallback';
  readonly tier?: CindyRealtimeTier;
}

export interface RealtimeDisplayPricingItem {
  readonly label: string;
  readonly price: number;
  readonly unit: string;
  readonly quantity: number;
  readonly tier?: string;
  readonly priceType?: 'exact' | 'estimated' | 'starting_at';
}

export interface RealtimeVoicePricingInput {
  readonly currency?: CindyRealtimeCurrency;
  readonly costDiscount?: number;
  readonly displayPricing?: {
    readonly items: readonly RealtimeDisplayPricingItem[];
  };
  readonly inputCostPerAudioToken?: number;
  readonly outputCostPerAudioToken?: number;
  readonly inputCostPerToken?: number;
  readonly outputCostPerToken?: number;
  readonly cacheReadInputTokenCost?: number;
  readonly inputCostPerAudioPerSecond?: number;
  readonly outputCostPerAudioPerSecond?: number;
  readonly inputCostPerSecond?: number;
  readonly outputCostPerSecond?: number;
}

const CINDY_REALTIME_ID = 'cindy/realtime';
const CINDY_REALTIME_PRO_ID = 'cindy/realtime-pro';

// Conversational per-minute token model calibrated against OpenAI Realtime GA
// tokenization (~600 audio input tokens/min, ~1,200 audio output tokens/min)
// with server_vad silence unbilled and multi-turn prompt caching:
// - Low: relaxed back-and-forth (~20s user + ~35s assistant speech/min, mostly cached)
// - High: dense multi-turn conversation with fresh context & partial cache misses
const AUDIO_IN_TOKENS_LOW = 350;
const AUDIO_OUT_TOKENS_LOW = 700;
const TEXT_IN_TOKENS_LOW = 1_000;
const TEXT_OUT_TOKENS_LOW = 120;
const CACHE_READ_TOKENS_LOW = 4_000;

const AUDIO_IN_TOKENS_HIGH = 1_200;
const AUDIO_OUT_TOKENS_HIGH = 1_500;
const TEXT_IN_TOKENS_HIGH = 2_500;
const TEXT_OUT_TOKENS_HIGH = 250;
const CACHE_READ_TOKENS_HIGH = 8_000;

/**
 * Fallback conversational per-minute cost reference for Cindy AI Gateway hidden
 * realtime aliases when live server pricing is unavailable (e.g. unupgraded
 * server, pre-sync cold start, or older paired Desktop host). Actual charges are
 * strictly billed by token usage.
 */
const FALLBACK_PER_MINUTE_ESTIMATES: Readonly<
  Record<CindyRealtimeTier, Readonly<Record<CindyRealtimeCurrency, CindyRealtimePerMinuteEstimate>>>
> = {
  standard: {
    USD: {
      tier: 'standard',
      currency: 'USD',
      min: 0.02,
      max: 0.05,
      rangeLabel: '$0.02–$0.05',
      source: 'fallback',
    },
    CNY: {
      tier: 'standard',
      currency: 'CNY',
      min: 0.15,
      max: 0.35,
      rangeLabel: '¥0.15–¥0.35',
      source: 'fallback',
    },
  },
  pro: {
    USD: {
      tier: 'pro',
      currency: 'USD',
      min: 0.06,
      max: 0.15,
      rangeLabel: '$0.06–$0.15',
      source: 'fallback',
    },
    CNY: {
      tier: 'pro',
      currency: 'CNY',
      min: 0.4,
      max: 1.0,
      rangeLabel: '¥0.4–¥1.0',
      source: 'fallback',
    },
  },
};

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizedDiscountMultiplier(costDiscount: unknown): number {
  if (
    typeof costDiscount === 'number' &&
    Number.isFinite(costDiscount) &&
    costDiscount > 0 &&
    costDiscount <= 1
  ) {
    return 1 - costDiscount;
  }
  return 1;
}

function roundEstimateAmount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 10) return Math.round(value);
  if (value >= 1) return Number(value.toFixed(1));
  if (value >= 0.01) return Number(value.toFixed(2));
  return Number(Math.max(0.001, value).toFixed(3));
}

function formatEstimateAmount(value: number, currency: CindyRealtimeCurrency): string {
  const symbol = currency === 'CNY' ? '¥' : '$';
  if (!Number.isFinite(value) || value <= 0) return `${symbol}0`;
  if (value >= 10) return `${symbol}${Math.round(value)}`;
  if (value >= 1) return `${symbol}${value.toFixed(1)}`;
  if (value >= 0.01) return `${symbol}${value.toFixed(2)}`;
  return `${symbol}${Math.max(0.001, value).toFixed(3)}`;
}

function buildLiveEstimate(
  rawMin: number,
  rawMax: number,
  currency: CindyRealtimeCurrency,
  tier?: CindyRealtimeTier,
): CindyRealtimePerMinuteEstimate {
  const low = Math.max(0, Math.min(rawMin, rawMax));
  const high = Math.max(low, rawMax);
  const min = roundEstimateAmount(low);
  const max = roundEstimateAmount(high);
  const lowStr = formatEstimateAmount(low, currency);
  const highStr = formatEstimateAmount(high, currency);
  return {
    currency,
    min,
    max,
    rangeLabel: lowStr === highStr ? lowStr : `${lowStr}–${highStr}`,
    source: 'live',
    ...(tier ? { tier } : {}),
  };
}

function displayItemRate(
  items: readonly RealtimeDisplayPricingItem[] | undefined,
  unit: string,
  labelMatcher: (normalizedLabel: string) => boolean,
): number | undefined {
  if (!items) return undefined;
  for (const item of items) {
    if (
      item.unit.trim().toLowerCase() === unit &&
      typeof item.price === 'number' &&
      Number.isFinite(item.price) &&
      item.price >= 0 &&
      typeof item.quantity === 'number' &&
      Number.isFinite(item.quantity) &&
      item.quantity > 0 &&
      labelMatcher(item.label.trim().toLowerCase())
    ) {
      return item.price / item.quantity;
    }
  }
  return undefined;
}

/**
 * Derive a live per-minute conversational cost estimate from Gateway / server
 * model pricing metadata (`displayPricing`, audio/text token rates, or duration
 * rates, adjusted by `costDiscount`). Returns `null` when currency or realtime
 * pricing rates are unavailable so callers can fall back cleanly.
 */
export function estimateRealtimePerMinuteFromModelPricing(
  input: RealtimeVoicePricingInput | null | undefined,
  tier?: CindyRealtimeTier,
): CindyRealtimePerMinuteEstimate | null {
  if (!input || (input.currency !== 'CNY' && input.currency !== 'USD')) return null;
  const currency = input.currency;
  const multiplier = normalizedDiscountMultiplier(input.costDiscount);
  const items = input.displayPricing?.items;

  // Priority 1: explicit per-minute server pricing rows.
  if (items && items.length > 0) {
    const minuteItems = items
      .filter(
        (item) =>
          item.unit.trim().toLowerCase() === 'minute' &&
          typeof item.price === 'number' &&
          Number.isFinite(item.price) &&
          item.price >= 0 &&
          typeof item.quantity === 'number' &&
          Number.isFinite(item.quantity) &&
          item.quantity > 0,
      )
      .map((item) => ({
        label: item.label.trim().toLowerCase(),
        rate: (item.price / item.quantity) * multiplier,
      }));
    if (minuteItems.length > 0) {
      const inputRates = minuteItems.filter((item) => /\binput\b/.test(item.label)).map((item) => item.rate);
      const outputRates = minuteItems.filter((item) => /\boutput\b/.test(item.label)).map((item) => item.rate);
      if (inputRates.length > 0 && outputRates.length > 0) {
        const low = 0.35 * Math.min(...inputRates) + 0.65 * Math.min(...outputRates);
        const high = Math.max(...inputRates) + Math.max(...outputRates);
        return buildLiveEstimate(low, high, currency, tier);
      }
      const allRates = minuteItems.map((item) => item.rate);
      return buildLiveEstimate(Math.min(...allRates), Math.max(...allRates), currency, tier);
    }
  }

  // Priority 2: audio + text token pricing (OpenAI Realtime GA / Gateway standard).
  const audioIn =
    nonNegativeFinite(input.inputCostPerAudioToken) ??
    displayItemRate(items, 'token', (label) => label === 'input audio tokens');
  const audioOut =
    nonNegativeFinite(input.outputCostPerAudioToken) ??
    displayItemRate(items, 'token', (label) => label === 'output audio tokens');
  if (audioIn !== undefined && audioOut !== undefined && (audioIn > 0 || audioOut > 0)) {
    const textIn =
      nonNegativeFinite(input.inputCostPerToken) ??
      displayItemRate(items, 'token', (label) => label === 'input price') ??
      0;
    const textOut =
      nonNegativeFinite(input.outputCostPerToken) ??
      displayItemRate(items, 'token', (label) => label === 'output price') ??
      0;
    const cacheRead =
      nonNegativeFinite(input.cacheReadInputTokenCost) ??
      displayItemRate(items, 'token', (label) => label === 'cache read') ??
      textIn * 0.1;
    const low =
      (AUDIO_IN_TOKENS_LOW * audioIn +
        AUDIO_OUT_TOKENS_LOW * audioOut +
        TEXT_IN_TOKENS_LOW * textIn +
        TEXT_OUT_TOKENS_LOW * textOut +
        CACHE_READ_TOKENS_LOW * cacheRead) *
      multiplier;
    const high =
      (AUDIO_IN_TOKENS_HIGH * audioIn +
        AUDIO_OUT_TOKENS_HIGH * audioOut +
        TEXT_IN_TOKENS_HIGH * textIn +
        TEXT_OUT_TOKENS_HIGH * textOut +
        CACHE_READ_TOKENS_HIGH * cacheRead) *
      multiplier;
    return buildLiveEstimate(low, high, currency, tier);
  }

  // Priority 3: per-second audio/duration pricing.
  const secIn =
    nonNegativeFinite(input.inputCostPerAudioPerSecond) ??
    nonNegativeFinite(input.inputCostPerSecond) ??
    displayItemRate(
      items,
      'second',
      (label) => label === 'input audio duration' || label === 'input duration',
    );
  const secOut =
    nonNegativeFinite(input.outputCostPerAudioPerSecond) ??
    nonNegativeFinite(input.outputCostPerSecond) ??
    displayItemRate(
      items,
      'second',
      (label) => label === 'output audio duration' || label === 'output duration',
    );
  if (secIn !== undefined && secOut !== undefined && (secIn > 0 || secOut > 0)) {
    return buildLiveEstimate(
      (20 * secIn + 35 * secOut) * multiplier,
      (60 * secIn + 60 * secOut) * multiplier,
      currency,
      tier,
    );
  }
  const singleSec = secIn !== undefined && secIn > 0 ? secIn : secOut !== undefined && secOut > 0 ? secOut : undefined;
  if (singleSec !== undefined) {
    return buildLiveEstimate(30 * singleSec * multiplier, 60 * singleSec * multiplier, currency, tier);
  }

  return null;
}

export function getCindyRealtimeTier(
  providerId: string | undefined,
  modelId: string | undefined,
): CindyRealtimeTier | null {
  if (providerId !== 'xd') return null;
  if (modelId === CINDY_REALTIME_ID) return 'standard';
  if (modelId === CINDY_REALTIME_PRO_ID) return 'pro';
  return null;
}

export function formatCindyRealtimePerMinuteRange(
  tier: CindyRealtimeTier,
  currency: CindyRealtimeCurrency,
): string {
  return FALLBACK_PER_MINUTE_ESTIMATES[tier][currency].rangeLabel;
}

export function resolveCindyRealtimePerMinuteRange(
  model: { readonly estimatedPerMinute?: Pick<CindyRealtimePerMinuteEstimate, 'rangeLabel'> } | undefined,
  tier: CindyRealtimeTier,
  fallbackCurrency: CindyRealtimeCurrency,
): string {
  const live = model?.estimatedPerMinute?.rangeLabel?.trim();
  return live ? live : formatCindyRealtimePerMinuteRange(tier, fallbackCurrency);
}

export function getCindyRealtimePerMinuteEstimate(
  providerId: string | undefined,
  modelId: string | undefined,
  currency: CindyRealtimeCurrency,
): CindyRealtimePerMinuteEstimate | null {
  const tier = getCindyRealtimeTier(providerId, modelId);
  return tier ? FALLBACK_PER_MINUTE_ESTIMATES[tier][currency] : null;
}
