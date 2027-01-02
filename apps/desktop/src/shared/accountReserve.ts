import { QUOTA_RESET_MIN_WINDOW_MS, QUOTA_RESET_WARN_MS } from '@cindy/maker-shared/quota-level';

export const MAX_ACCOUNT_RESERVE_PERCENT = 99;
export const ACCOUNT_RESERVE_PRESETS = [0, 10, 20, 30, 50] as const;

export interface AccountReserveSetting {
  reservePercent?: number;
  reserveUntilReset?: true;
}

export interface QuotaReserve {
  percent: number;
  untilReset?: boolean;
  always?: number;
}

export interface ReserveWindow {
  usedPercent: number;
  resetAtMs: number | null;
  windowMs: number;
}

export function isAccountReservePercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_ACCOUNT_RESERVE_PERCENT;
}

export function accountReserveSetting(raw: { reservePercent?: unknown; reserveUntilReset?: unknown }): AccountReserveSetting {
  return {
    ...(isAccountReservePercent(raw.reservePercent) ? { reservePercent: raw.reservePercent } : {}),
    ...(raw.reserveUntilReset === true ? { reserveUntilReset: true as const } : {}),
  };
}

export function accountReservePatch<T extends AccountReserveSetting>(
  account: T, change: { reservePercent?: number; reserveUntilReset?: boolean },
): T {
  const next = { ...account };
  if (change.reservePercent !== undefined) next.reservePercent = change.reservePercent;
  if (change.reserveUntilReset === true) next.reserveUntilReset = true;
  else if (change.reserveUntilReset === false) delete next.reserveUntilReset;
  return next;
}

export function combineReserve(account: AccountReserveSetting | undefined, inherited: number, requested = 0): QuotaReserve {
  return {
    percent: Math.max(account?.reservePercent ?? inherited, requested),
    ...(account?.reserveUntilReset ? { untilReset: true } : {}),
    ...(requested > 0 ? { always: requested } : {}),
  };
}

export function toQuotaReserve(reserve: number | QuotaReserve): QuotaReserve {
  return typeof reserve === 'number' ? { percent: reserve, always: reserve } : reserve;
}

export function reservedPercentOf(window: ReserveWindow, reserve: QuotaReserve, now: number): number {
  const leftMs = window.resetAtMs === null ? Infinity : window.resetAtMs - now;
  if (leftMs <= 0) return 0;
  const always = reserve.always ?? 0;
  if (window.windowMs > 0 && window.windowMs <= QUOTA_RESET_MIN_WINDOW_MS) return always;
  if (reserve.untilReset || leftMs >= QUOTA_RESET_WARN_MS) return reserve.percent;
  return Math.max(always, Math.floor(reserve.percent * leftMs / QUOTA_RESET_WARN_MS));
}

const leftOf = (window: ReserveWindow) => Math.min(100, Math.max(0, 100 - window.usedPercent));

export function reservedWindow<T extends ReserveWindow>(
  windows: readonly T[], reserve: QuotaReserve, now: number, bufferPercent = 0,
): T | null {
  const reached = windows.filter(window => {
    const percent = reservedPercentOf(window, reserve, now);
    return percent > 0 && leftOf(window) <= percent + bufferPercent;
  });
  return reached.reduce<T | null>((tightest, window) => !tightest || leftOf(window) < leftOf(tightest) ? window : tightest, null);
}

export function windowsAfterReserve<T extends ReserveWindow>(windows: readonly T[], reserve: QuotaReserve, now: number): T[] {
  const always = reserve.always ?? 0;
  return windows.map(window => {
    const percent = reservedPercentOf(window, reserve, now);
    return percent > always ? { ...window, usedPercent: Math.min(100, window.usedPercent + percent) } : window;
  });
}
