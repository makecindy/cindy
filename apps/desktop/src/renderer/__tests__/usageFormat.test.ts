import { describe, expect, it } from 'vitest';

import {
  formatCompactMoney,
  formatCompactTokens,
  formatMoney,
  formatTurnCostMoney,
  formatTurnCostUsd,
  formatUsd,
} from '@/lib/usageFormat';

function usd(amount: number) {
  return { amount, currency: 'USD' as const, approximate: false, kind: 'actual-cost' as const };
}

function cny(amount: number) {
  return { amount, currency: 'CNY' as const, approximate: false, kind: 'actual-cost' as const };
}

describe('formatCompactTokens', () => {
  it('uses B for billion-scale token counts', () => {
    expect(formatCompactTokens(491_400_000)).toBe('491.4M');
    expect(formatCompactTokens(10_166_600_000)).toBe('10.2B');
  });

  it('keeps smaller values in k/M buckets', () => {
    expect(formatCompactTokens(999)).toBe('999');
    expect(formatCompactTokens(1_500)).toBe('1.5k');
    expect(formatCompactTokens(2_000_000)).toBe('2.0M');
  });
});

describe('formatTurnCostMoney', () => {
  it('renders a true zero without a less-than label', () => {
    expect(
      formatTurnCostMoney({
        amount: 0,
        currency: 'CNY',
        approximate: false,
        kind: 'actual-cost',
      }),
    ).toBe('¥0.00');
    expect(
      formatTurnCostMoney({
        amount: 0,
        currency: 'USD',
        approximate: true,
        kind: 'value-estimate',
      }),
    ).toBe('$0.00');
  });

  it('rounds half-cent costs up to match the billing page', () => {
    expect(formatTurnCostMoney(usd(0.015))).toBe('$0.02');
    expect(formatTurnCostMoney(usd(1.005))).toBe('$1.01');
    expect(formatTurnCostMoney(cny(0.045))).toBe('¥0.05');
  });
});

describe('cent rounding consistency', () => {
  it('formats sub-10 amounts with the same half-cent rounding as the compact formatter', () => {
    expect(formatMoney(usd(0.015))).toBe('$0.02');
    expect(formatMoney(usd(2.675))).toBe('$2.68');
    expect(formatMoney(cny(0.045))).toBe('¥0.05');
    expect(formatMoney(usd(0.015))).toBe(formatCompactMoney(usd(0.015)));
  });

  it('rounds half-cent USD fallbacks to cents', () => {
    expect(formatUsd(0.015)).toBe('$0.02');
    expect(formatUsd(2.675)).toBe('$2.68');
    expect(formatTurnCostUsd(0.015)).toBe('$0.02');
    expect(formatTurnCostUsd(2.675)).toBe('$2.68');
  });
});
