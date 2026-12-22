import type { ModelAccessCreditUsage } from '../../shared/modelAccess';

const LEDGER_SCALE = 1_000_000_000n;
const LEDGER_PATTERN = /^(-?)(0|[1-9]\d{0,9})(?:\.(\d{1,9}))?$/;

function ledgerUnits(value: string): bigint | null {
  const match = LEDGER_PATTERN.exec(value.trim());
  if (!match) return null;
  const fraction = (match[3] ?? '').padEnd(9, '0');
  const units = BigInt(match[2]) * LEDGER_SCALE + BigInt(fraction || '0');
  return match[1] === '-' ? -units : units;
}

function toCurrency(units: bigint): number | null {
  if (units > BigInt(Number.MAX_SAFE_INTEGER) || units < -BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(units) / Number(LEDGER_SCALE);
}

export interface CreditTotals {
  used: number;
  total: number;
}

export function resolveCreditTotals(
  usage: ModelAccessCreditUsage | null,
): CreditTotals | null {
  if (!usage) return null;

  let usedUnits = 0n;
  let totalUnits = 0n;

  for (const pool of [usage.plan, usage.purchased, usage.promotional]) {
    if (pool.used === null || pool.total === null) {
      const remaining = ledgerUnits(pool.remaining);
      if (remaining === null || remaining < 0n) return null;
      totalUnits += remaining;
      continue;
    }
    const used = ledgerUnits(pool.used);
    const total = ledgerUnits(pool.total);
    if (used === null || total === null || used < 0n || total < 0n) return null;
    usedUnits += used;
    totalUnits += total;
  }

  if (totalUnits === 0n) return null;
  const used = toCurrency(usedUnits);
  const total = toCurrency(totalUnits);
  if (used === null || total === null) return null;
  return { used, total };
}
