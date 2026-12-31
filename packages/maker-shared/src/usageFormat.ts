const TOKEN_UNITS: ReadonlyArray<{ divisor: number; suffix: string }> = [
  { divisor: 1_000, suffix: 'k' },
  { divisor: 1_000_000, suffix: 'M' },
  { divisor: 1_000_000_000, suffix: 'B' },
];

const UNIT_CARRY_THRESHOLD = 999.95;

export function formatCompactTokens(n: number): string {
  if (n < TOKEN_UNITS[0].divisor) return String(n);
  const unit = TOKEN_UNITS.find(({ divisor }) => n / divisor < UNIT_CARRY_THRESHOLD)
    ?? TOKEN_UNITS[TOKEN_UNITS.length - 1];
  const tenths = Math.round(n / (unit.divisor / 10));
  return `${(tenths / 10).toFixed(1)}${unit.suffix}`;
}

export * from './runningTokenRateHistory.js';
export * from './generationTrace.js';
