export const SLOW_FS_TIMEOUT_FACTOR = 5;

export function slowFsScaledTimeout(ms: number, reason: string): number {
  if (!(Symbol.for('cindy.testSlowFs') in globalThis)) return ms;
  const scaled = ms * SLOW_FS_TIMEOUT_FACTOR;
  process.stderr.write(`[test-slow-fs] timeout ${ms}ms -> ${scaled}ms: ${reason}\n`);
  return scaled;
}
