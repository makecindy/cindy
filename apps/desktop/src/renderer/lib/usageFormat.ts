import { formatCompactTokens } from '@cindy/maker-shared/usage-format';

import type { RegionalMoney } from '../../shared/regionalMoney';

export { formatItemizedUsageModelLabel, formatModelShort } from '../../shared/usageModelLabel';

export { formatCompactTokens };

export const DAILY_SOFT_LIMIT_FACTOR = 4.5;

export function formatCompactUsd(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
  return `$${Math.round(n)}`;
}

export function formatUsd(n: number): string {
  if (n < 10) return `$${formatCents(n)}`;
  return formatCompactUsd(n);
}

export function formatTurnCostUsd(n: number): string {
  if (n >= 0.01) return `$${formatCents(n)}`;
  return '<$0.01';
}

function moneyPrefix(money: RegionalMoney): string {
  return money.currency === 'CNY' ? '¥' : '$';
}

export function formatCompactMoney(money: RegionalMoney): string {
  const prefix = moneyPrefix(money);
  if (money.amount >= 1000) return `${prefix}${(money.amount / 1000).toFixed(1)}k`;
  const fixed = formatCents(money.amount);
  return `${prefix}${fixed.endsWith('.00') ? fixed.slice(0, -3) : fixed}`;
}

const centsFormatter = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatCents(amount: number): string {
  if (amount === 0) return '0.00';
  return centsFormatter.format(amount);
}

export function formatMoney(money: RegionalMoney): string {
  if (money.amount < 10) return `${moneyPrefix(money)}${formatCents(money.amount)}`;
  return formatCompactMoney(money);
}

export function formatTurnCostMoney(money: RegionalMoney): string {
  const symbol = money.currency === 'CNY' ? '¥' : '$';
  if (money.amount === 0) {
    return `${symbol}0.00`;
  }
  if (money.amount >= 0.01) {
    return `${symbol}${formatCents(money.amount)}`;
  }
  return `<${symbol}0.01`;
}

