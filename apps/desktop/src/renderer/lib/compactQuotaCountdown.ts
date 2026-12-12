import type { TFunction } from 'i18next';

const MINUTE_MS = 60_000;

export function formatQuotaRemainingDuration(
  remainMs: number,
  t: TFunction,
  options?: { compact?: boolean },
): string | null {
  if (!Number.isFinite(remainMs) || remainMs <= 0) return null;
  const minutes = Math.max(1, Math.ceil(remainMs / MINUTE_MS));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) {
    return hours
      ? `${days}${t('todaySpend.unit.day')} ${hours}${t('todaySpend.unit.hour')}`
      : `${days}${t('todaySpend.unit.day')}`;
  }
  if (hours > 0) {
    return options?.compact || !rest
      ? `${hours}${t('todaySpend.unit.hour')}`
      : `${hours}${t('todaySpend.unit.hour')} ${rest}${t('todaySpend.unit.minute')}`;
  }
  return `${minutes}${t('todaySpend.unit.minute')}`;
}

export function formatCompactTimeUntilReset(
  epochSeconds: number | null | undefined,
  nowMs: number,
  t: TFunction,
  windowMinutes?: number | null,
): string | null {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return null;
  }
  let remainMs = epochSeconds * 1000 - nowMs;
  if (remainMs <= 0) return null;
  if (typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    remainMs = Math.min(remainMs, windowMinutes * MINUTE_MS);
  }
  if (remainMs < MINUTE_MS) {
    return `${Math.max(1, Math.ceil(remainMs / 1000))}${t('todaySpend.unit.second')}`;
  }
  return formatQuotaRemainingDuration(remainMs, t, { compact: true });
}

export const FIVE_HOUR_WINDOW_MINUTES = 5 * 60;
export const WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;
