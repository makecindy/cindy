import { useTranslation } from 'react-i18next';

import { useMinuteClock } from './useMinuteClock';

const ONE_MINUTE = 60_000;
const ONE_HOUR = 60 * ONE_MINUTE;
const ONE_DAY = 24 * ONE_HOUR;
const SEVEN_DAYS = 7 * ONE_DAY;

type TFunc = (key: string, options?: Record<string, unknown>) => string;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function tr(
  t: TFunc | undefined,
  key: string,
  fallback: string,
  options?: Record<string, unknown>,
): string {
  const value = t ? t(key, options) : '';
  return value && value !== key ? value : fallback;
}

export function formatRelative(createdAtMs: number, nowMs: number, t?: TFunc): string {
  const delta = nowMs - createdAtMs;

  if (delta < ONE_MINUTE) {
    return tr(t, 'chat.messageActionBar.relative.justNow', 'just now');
  }
  if (delta < ONE_HOUR) {
    const count = Math.floor(delta / ONE_MINUTE);
    return tr(t, 'chat.messageActionBar.relative.minutesAgo', count === 1 ? '1 minute ago' : `${count} minutes ago`, { count });
  }
  if (delta < ONE_DAY) {
    const count = Math.floor(delta / ONE_HOUR);
    return tr(t, 'chat.messageActionBar.relative.hoursAgo', count === 1 ? '1 hour ago' : `${count} hours ago`, { count });
  }
  if (delta < SEVEN_DAYS) {
    const count = Math.floor(delta / ONE_DAY);
    return tr(t, 'chat.messageActionBar.relative.daysAgo', count === 1 ? '1 day ago' : `${count} days ago`, { count });
  }

  const d = new Date(createdAtMs);
  const now = new Date(nowMs);
  const sameYear = d.getFullYear() === now.getFullYear();
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  return sameYear
    ? `${mm}-${dd} ${hh}:${mi}`
    : `${d.getFullYear()}-${mm}-${dd} ${hh}:${mi}`;
}

export function formatAbsolute(createdAt: string | undefined): string {
  if (!createdAt) return '';
  const ms = new Date(createdAt).getTime();
  if (Number.isNaN(ms)) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

interface Options {
  hovered: boolean;
}

export function useRelativeTime(createdAt: string | undefined, { hovered }: Options): string {
  const { t } = useTranslation();
  const ms = createdAt ? Date.parse(createdAt) : NaN;
  useMinuteClock(hovered && Number.isFinite(ms));
  return Number.isFinite(ms) ? formatRelative(ms, Date.now(), t) : '';
}
