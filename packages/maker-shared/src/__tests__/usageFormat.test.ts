import { describe, expect, it } from 'vitest';

import {
  estimateRealtimePerMinuteFromModelPricing,
  formatCindyRealtimePerMinuteRange,
  getCindyRealtimePerMinuteEstimate,
  getCindyRealtimeTier,
  resolveCindyRealtimePerMinuteRange,
} from '../realtimeVoicePricing';
import { formatCompactTokens } from '../usageFormat';

describe('formatCompactTokens', () => {
  it('小于 1k 原样输出', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(1)).toBe('1');
    expect(formatCompactTokens(999)).toBe('999');
  });

  it('千位档一位小数', () => {
    expect(formatCompactTokens(1000)).toBe('1.0k');
    expect(formatCompactTokens(12_400)).toBe('12.4k');
    expect(formatCompactTokens(999_949)).toBe('999.9k');
  });

  it('百万档一位小数', () => {
    expect(formatCompactTokens(1_000_000)).toBe('1.0M');
    expect(formatCompactTokens(2_107_700)).toBe('2.1M');
  });

  it('十亿档一位小数(重度会话的 cache read 会到这个量级)', () => {
    expect(formatCompactTokens(1_000_000_000)).toBe('1.0B');
    expect(formatCompactTokens(9_290_698_420)).toBe('9.3B');
  });

  it('舍入达到 1000.0 时进到上一档', () => {
    expect(formatCompactTokens(999_999)).toBe('1.0M');
    expect(formatCompactTokens(999_950)).toBe('1.0M');
    expect(formatCompactTokens(999_999_999)).toBe('1.0B');
    expect(formatCompactTokens(999_949_999)).toBe('999.9M');
  });

  it.each([
    [1_149, '1.1k'],
    [1_150, '1.2k'],
    [1_151, '1.2k'],
    [1_149_999, '1.1M'],
    [1_150_000, '1.2M'],
    [1_150_001, '1.2M'],
    [1_149_999_999, '1.1B'],
    [1_150_000_000, '1.2B'],
    [1_150_000_001, '1.2B'],
    [1_000_050_000_000, '1000.1B'],
  ] as const)('rounds %i tokens to %s without dropping decimal ties', (tokens, expected) => {
    expect(formatCompactTokens(tokens)).toBe(expected);
  });

  it('超出最大档继续用 B 表达', () => {
    expect(formatCompactTokens(1_000_000_000_000)).toBe('1000.0B');
  });
});

describe('realtimeVoicePricing', () => {
  it.each([
    ['xd', 'cindy/realtime', 'USD', 'standard', '$0.02–$0.05'],
    ['xd', 'cindy/realtime', 'CNY', 'standard', '¥0.15–¥0.35'],
    ['xd', 'cindy/realtime-pro', 'USD', 'pro', '$0.06–$0.15'],
    ['xd', 'cindy/realtime-pro', 'CNY', 'pro', '¥0.4–¥1.0'],
  ] as const)(
    'returns per-minute estimate for %s %s in %s',
    (providerId, modelId, currency, expectedTier, expectedRange) => {
      expect(getCindyRealtimeTier(providerId, modelId)).toBe(expectedTier);
      expect(formatCindyRealtimePerMinuteRange(expectedTier, currency)).toBe(expectedRange);
      expect(getCindyRealtimePerMinuteEstimate(providerId, modelId, currency)).toMatchObject({
        tier: expectedTier,
        currency,
        rangeLabel: expectedRange,
      });
    },
  );

  it.each([
    ['openai-byok', 'cindy/realtime'],
    ['xd', 'gpt-realtime-mini'],
    ['xd', 'gpt-realtime-2'],
    [undefined, 'cindy/realtime'],
  ] as const)('omits estimate for non-alias route (%s, %s)', (providerId, modelId) => {
    expect(getCindyRealtimeTier(providerId, modelId)).toBeNull();
    expect(getCindyRealtimePerMinuteEstimate(providerId, modelId, 'USD')).toBeNull();
  });

  it('derives live per-minute estimates from raw audio+text token prices and discounts', () => {
    const miniUsd = estimateRealtimePerMinuteFromModelPricing(
      {
        currency: 'USD',
        inputCostPerAudioToken: 0.00001,
        outputCostPerAudioToken: 0.00002,
        inputCostPerToken: 0.0000006,
        outputCostPerToken: 0.0000024,
        cacheReadInputTokenCost: 0.00000006,
      },
      'standard',
    );
    expect(miniUsd).toEqual({
      tier: 'standard',
      currency: 'USD',
      min: 0.02,
      max: 0.04,
      rangeLabel: '$0.02–$0.04',
      source: 'live',
    });

    const miniCny = estimateRealtimePerMinuteFromModelPricing(
      {
        currency: 'CNY',
        inputCostPerAudioToken: 0.00007,
        outputCostPerAudioToken: 0.00014,
        inputCostPerToken: 0.0000042,
        outputCostPerToken: 0.0000168,
        cacheReadInputTokenCost: 0.00000042,
      },
      'standard',
    );
    expect(miniCny).toMatchObject({
      tier: 'standard',
      currency: 'CNY',
      rangeLabel: '¥0.13–¥0.31',
      source: 'live',
    });

    const proUsd = estimateRealtimePerMinuteFromModelPricing(
      {
        currency: 'USD',
        inputCostPerAudioToken: 0.000032,
        outputCostPerAudioToken: 0.000064,
        inputCostPerToken: 0.000004,
        outputCostPerToken: 0.000024,
        cacheReadInputTokenCost: 0.0000004,
      },
      'pro',
    );
    expect(proUsd).toMatchObject({
      tier: 'pro',
      currency: 'USD',
      rangeLabel: '$0.06–$0.15',
      source: 'live',
    });

    const proHalfOff = estimateRealtimePerMinuteFromModelPricing(
      {
        currency: 'USD',
        costDiscount: 0.5,
        inputCostPerAudioToken: 0.000032,
        outputCostPerAudioToken: 0.000064,
        inputCostPerToken: 0.000004,
        outputCostPerToken: 0.000024,
        cacheReadInputTokenCost: 0.0000004,
      },
      'pro',
    );
    expect(proHalfOff).toMatchObject({
      rangeLabel: '$0.03–$0.08',
      source: 'live',
    });

    const fullyDiscounted = estimateRealtimePerMinuteFromModelPricing({
      currency: 'CNY',
      costDiscount: 1,
      inputCostPerAudioToken: 0.00007,
      outputCostPerAudioToken: 0.00014,
    });
    expect(fullyDiscounted).toMatchObject({
      min: 0,
      max: 0,
      rangeLabel: '¥0',
      source: 'live',
    });
  });

  it('derives live per-minute estimates from displayPricing minute, token, and second rows', () => {
    expect(
      estimateRealtimePerMinuteFromModelPricing({
        currency: 'USD',
        displayPricing: {
          items: [{ label: 'Voice Call', price: 0.05, unit: 'minute', quantity: 1 }],
        },
      }),
    ).toEqual({
      currency: 'USD',
      min: 0.05,
      max: 0.05,
      rangeLabel: '$0.05',
      source: 'live',
    });

    expect(
      estimateRealtimePerMinuteFromModelPricing({
        currency: 'USD',
        displayPricing: {
          items: [
            { label: 'Input Audio Tokens', price: 32, unit: 'token', quantity: 1_000_000 },
            { label: 'Output Audio Tokens', price: 64, unit: 'token', quantity: 1_000_000 },
            { label: 'Input Price', price: 4, unit: 'token', quantity: 1_000_000 },
            { label: 'Output Price', price: 24, unit: 'token', quantity: 1_000_000 },
            { label: 'Cache Read', price: 0.4, unit: 'token', quantity: 1_000_000 },
          ],
        },
      }),
    ).toMatchObject({
      currency: 'USD',
      rangeLabel: '$0.06–$0.15',
      source: 'live',
    });

    expect(
      estimateRealtimePerMinuteFromModelPricing({
        currency: 'CNY',
        inputCostPerAudioPerSecond: 0.002,
        outputCostPerAudioPerSecond: 0.004,
      }),
    ).toMatchObject({
      currency: 'CNY',
      rangeLabel: '¥0.18–¥0.36',
      source: 'live',
    });
  });

  it('returns null when currency or audio pricing is missing and falls back via resolve helper', () => {
    expect(estimateRealtimePerMinuteFromModelPricing(undefined)).toBeNull();
    expect(
      estimateRealtimePerMinuteFromModelPricing({
        inputCostPerAudioToken: 0.00001,
        outputCostPerAudioToken: 0.00002,
      }),
    ).toBeNull();
    expect(
      estimateRealtimePerMinuteFromModelPricing({
        currency: 'USD',
        inputCostPerToken: 0.000001,
        outputCostPerToken: 0.000002,
      }),
    ).toBeNull();
    expect(
      resolveCindyRealtimePerMinuteRange(
        { estimatedPerMinute: { rangeLabel: '¥0.13–¥0.31' } },
        'standard',
        'USD',
      ),
    ).toBe('¥0.13–¥0.31');
    expect(resolveCindyRealtimePerMinuteRange(undefined, 'standard', 'CNY')).toBe('¥0.15–¥0.35');
  });
});
