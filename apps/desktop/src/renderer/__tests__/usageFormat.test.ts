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

describe('usage money formatting', () => {
  const money = (
    amount: number,
    currency: 'USD' | 'CNY',
    kind: 'actual-cost' | 'value-estimate' = 'actual-cost',
  ) => ({ amount, currency, approximate: kind === 'value-estimate', kind });

  it('rounds regional money consistently at half-cent values', () => {
    for (const currency of ['USD', 'CNY'] as const) {
      const symbol = currency === 'USD' ? '$' : '¥';
      for (const kind of ['actual-cost', 'value-estimate'] as const) {
        for (const [amount, fixed] of [
          [1.0049, '1.00'],
          [1.005, '1.01'],
          [1.0051, '1.01'],
          [2.6749, '2.67'],
          [2.67499999999, '2.67'],
          [2.675, '2.68'],
          [2.6751, '2.68'],
          [9.99499999999, '9.99'],
        ] as const) {
          const value = money(amount, currency, kind);
          expect(formatMoney(value)).toBe(`${symbol}${fixed}`);
          expect(formatTurnCostMoney(value)).toBe(`${symbol}${fixed}`);
          if (amount === 1.005 || amount === 2.675) {
            expect(formatCompactMoney(value)).toBe(`${symbol}${fixed}`);
          }
        }
      }

      expect(formatMoney(money(0.0049, currency))).toBe(`${symbol}0.00`);
      expect(formatMoney(money(0.005, currency))).toBe(`${symbol}0.01`);
      expect(formatMoney(money(12.345, currency))).toBe(`${symbol}12.35`);
      expect(formatMoney(money(1000, currency))).toBe(`${symbol}1.0k`);
      expect(formatTurnCostMoney(money(0.0099, currency))).toBe(`<${symbol}0.01`);
      expect(formatTurnCostMoney(money(0.01, currency))).toBe(`${symbol}0.01`);
    }
  });

  it('rounds USD fee formatters consistently and preserves their compact labels', () => {
    for (const [amount, fixed] of [
      [1.0049, '1.00'],
      [1.005, '1.01'],
      [1.0051, '1.01'],
      [2.6749, '2.67'],
      [2.67499999999, '2.67'],
      [2.675, '2.68'],
      [2.6751, '2.68'],
      [9.99499999999, '9.99'],
    ] as const) {
      expect(formatUsd(amount)).toBe(`$${fixed}`);
      expect(formatTurnCostUsd(amount)).toBe(`$${fixed}`);
    }

    expect(formatUsd(0.0049)).toBe('$0.00');
    expect(formatTurnCostUsd(0)).toBe('<$0.01');
    expect(formatTurnCostUsd(0.0099)).toBe('<$0.01');
    expect(formatTurnCostUsd(0.01)).toBe('$0.01');
    expect(formatUsd(12.345)).toBe('$12');
    expect(formatUsd(1000)).toBe('$1.0k');
  });

  it('does not round values below the half-cent boundary up early', () => {
    for (const currency of ['USD', 'CNY'] as const) {
      const symbol = currency === 'USD' ? '$' : '¥';
      expect(formatCompactMoney(money(2.67499999999, currency))).toBe(`${symbol}2.67`);
      expect(formatMoney(money(2.67499999999, currency))).toBe(`${symbol}2.67`);
      expect(formatTurnCostMoney(money(2.67499999999, currency))).toBe(`${symbol}2.67`);
      expect(formatCompactMoney(money(9.99499999999, currency))).toBe(`${symbol}9.99`);
      expect(formatMoney(money(9.99499999999, currency))).toBe(`${symbol}9.99`);
      expect(formatTurnCostMoney(money(9.99499999999, currency))).toBe(`${symbol}9.99`);
    }
    expect(formatUsd(2.67499999999)).toBe('$2.67');
    expect(formatTurnCostUsd(2.67499999999)).toBe('$2.67');
    expect(formatUsd(9.99499999999)).toBe('$9.99');
    expect(formatTurnCostUsd(9.99499999999)).toBe('$9.99');
    expect(formatMoney(money(-0, 'USD'))).toBe('$0.00');
    expect(formatTurnCostMoney(money(-0, 'USD'))).toBe('$0.00');
    expect(formatUsd(-0)).toBe('$0.00');
  });
});
