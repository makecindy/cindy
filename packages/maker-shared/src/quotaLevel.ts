export type QuotaLevel = 'normal' | 'warn' | 'crit';

export const QUOTA_WARN_REMAINING_PERCENT = 30;
export const QUOTA_CRIT_REMAINING_PERCENT = 10;

const RANK: Record<QuotaLevel, number> = { normal: 0, warn: 1, crit: 2 };

export function quotaLevelFromRemaining(remainingPercent: number): QuotaLevel {
  if (!Number.isFinite(remainingPercent)) return 'normal';
  if (remainingPercent <= QUOTA_CRIT_REMAINING_PERCENT) return 'crit';
  if (remainingPercent <= QUOTA_WARN_REMAINING_PERCENT) return 'warn';
  return 'normal';
}

export function quotaLevelFromUsed(usedPercent: number): QuotaLevel {
  return Number.isFinite(usedPercent) ? quotaLevelFromRemaining(100 - usedPercent) : 'normal';
}

export function quotaLevelFromSeverity(severity: string | null | undefined): QuotaLevel {
  const value = severity?.trim().toLowerCase() ?? '';
  if (!value || value === 'normal') return 'normal';
  if (/exceed|critical|reject|blocked|limit_reached/.test(value)) return 'crit';
  return 'warn';
}

export function strongerQuotaLevel(...levels: QuotaLevel[]): QuotaLevel {
  return levels.reduce<QuotaLevel>((max, level) => (RANK[level] > RANK[max] ? level : max), 'normal');
}

export const QUOTA_RESET_WARN_MS = 24 * 60 * 60_000;
export const QUOTA_RESET_CRIT_MS = 6 * 60 * 60_000;
export const QUOTA_RESET_MIN_WINDOW_MS = 24 * 60 * 60_000;

export function resetTimeLevel(leftMs: number, unusedAtReset: boolean): QuotaLevel {
  if (!unusedAtReset || !Number.isFinite(leftMs) || leftMs <= 0) return 'normal';
  if (leftMs <= QUOTA_RESET_CRIT_MS) return 'crit';
  if (leftMs <= QUOTA_RESET_WARN_MS) return 'warn';
  return 'normal';
}

export const QUOTA_EXPIRING_MIN_UNUSED_PERCENT = 10;

export function willLeaveQuotaUnused(window: {
  usedPercent: number;
  windowMs: number;
  leftMs: number;
}): boolean {
  const { usedPercent, windowMs, leftMs } = window;
  if (!(windowMs > QUOTA_RESET_MIN_WINDOW_MS) || !(leftMs > 0) || leftMs >= windowMs) return false;
  if (!Number.isFinite(usedPercent) || usedPercent >= 100) return false;
  const used = Math.max(0, usedPercent);
  const projectedUsed = used * (windowMs / (windowMs - leftMs));
  return 100 - projectedUsed >= QUOTA_EXPIRING_MIN_UNUSED_PERCENT;
}
