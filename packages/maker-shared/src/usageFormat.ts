const TOKEN_UNITS: ReadonlyArray<{ divisor: number; suffix: string }> = [
  { divisor: 1_000, suffix: 'k' },
  { divisor: 1_000_000, suffix: 'M' },
  { divisor: 1_000_000_000, suffix: 'B' },
];

const UNIT_CARRY_THRESHOLD = 999.95;

export function formatCompactTokens(n: number): string {
  if (n < TOKEN_UNITS[0].divisor) return String(n);
  for (const { divisor, suffix } of TOKEN_UNITS) {
    const scaled = n / divisor;
    if (scaled < UNIT_CARRY_THRESHOLD) return `${scaled.toFixed(1)}${suffix}`;
  }
  const largest = TOKEN_UNITS[TOKEN_UNITS.length - 1];
  return `${(n / largest.divisor).toFixed(1)}${largest.suffix}`;
}

export * from './runningTokenRateHistory.js';
export * from './generationTrace.js';
