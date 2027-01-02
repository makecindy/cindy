import { describe, expect, it } from 'vitest';
import {
  accountReservePatch, accountReserveSetting, combineReserve, reservedPercentOf, reservedWindow, windowsAfterReserve, type ReserveWindow,
} from '../accountReserve.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const window = (usedPercent: number, windowHours: number, resetInHours: number | null): ReserveWindow => ({
  usedPercent, windowMs: windowHours * HOUR, resetAtMs: resetInHours === null ? null : NOW + resetInHours * HOUR,
});
const week = (usedPercent: number, resetInHours: number | null = 72) => window(usedPercent, 168, resetInHours);
const held = (windows: ReserveWindow[], reserve: Parameters<typeof reservedWindow>[1]) => reservedWindow(windows, reserve, NOW) !== null;

describe('account quota reserve', () => {
  it('holds a weekly or monthly window at the line and ignores the 5-hour window', () => {
    expect(held([week(79)], { percent: 20 })).toBe(false);
    expect(held([week(80)], { percent: 20 })).toBe(true);
    expect(held([window(85, 720, 200)], { percent: 20 })).toBe(true);
    expect(held([window(95, 5, 3), week(10)], { percent: 20 })).toBe(false);
  });

  it('releases the reserve evenly over the last 24 hours unless that is turned off for the account', () => {
    const kept = (resetInHours: number | null, untilReset = false) =>
      reservedPercentOf(week(50, resetInHours), { percent: 20, untilReset }, NOW);
    expect([null, 72, 24, 18, 12, 6, 1, 0].map(hours => kept(hours))).toEqual([20, 20, 20, 15, 10, 5, 0, 0]);
    expect([24, 12, 1].map(hours => kept(hours, true))).toEqual([20, 20, 20]);
    expect(held([week(85, 24)], { percent: 20 })).toBe(true);
    expect(held([week(85, 12)], { percent: 20 })).toBe(false);
    expect(held([week(90, 12)], { percent: 20 })).toBe(true);
    expect(held([week(90, 1)], { percent: 20, untilReset: true })).toBe(true);
    expect(held([week(90, -1)], { percent: 20, untilReset: true })).toBe(false);
    expect(held([week(90, null)], { percent: 20 })).toBe(true);
  });

  it('never releases a limit set by sharing or a route, and keeps counting every window for it', () => {
    const shared = combineReserve({ reservePercent: 10 }, 0, 30);
    expect(held([week(75, 2)], shared)).toBe(true);
    expect(held([window(75, 5, 2)], shared)).toBe(true);
    expect(held([week(65, 2)], shared)).toBe(false);
    expect(held([week(0, 2)], combineReserve(undefined, 0, 100))).toBe(true);
    const accountStricter = combineReserve({ reservePercent: 40 }, 0, 10);
    expect(reservedPercentOf(week(50), accountStricter, NOW)).toBe(40);
    expect(reservedPercentOf(week(50, 12), accountStricter, NOW)).toBe(20);
    expect(reservedPercentOf(week(50, 2), accountStricter, NOW)).toBe(10);
  });

  it('lets an explicit 0 on the account replace the provider value saved earlier', () => {
    expect(combineReserve(undefined, 15).percent).toBe(15);
    expect(combineReserve({ reservePercent: 0 }, 15).percent).toBe(0);
    expect(combineReserve({ reservePercent: 30 }, 15).percent).toBe(30);
  });

  it('compares accounts by what is left above the reserve', () => {
    const [weekly, fiveHour] = windowsAfterReserve([week(60), window(60, 5, 3)], { percent: 20 }, NOW);
    expect(weekly.usedPercent).toBe(80);
    expect(fiveHour.usedPercent).toBe(60);
    expect(windowsAfterReserve([week(60, 12)], { percent: 20 }, NOW)[0].usedPercent).toBe(70);
    expect(windowsAfterReserve([week(60, 1)], { percent: 20 }, NOW)[0].usedPercent).toBe(60);
    expect(windowsAfterReserve([week(60)], combineReserve(undefined, 0, 20), NOW)[0].usedPercent).toBe(60);
  });

  it('reads and changes only valid settings', () => {
    expect(accountReserveSetting({ reservePercent: 20, reserveUntilReset: true })).toEqual({ reservePercent: 20, reserveUntilReset: true });
    expect(accountReserveSetting({ reservePercent: 100, reserveUntilReset: 'yes' })).toEqual({});
    expect(accountReserveSetting({ reservePercent: 12.5 })).toEqual({});
    const account = { id: 'a', reservePercent: 20, reserveUntilReset: true as const };
    expect(accountReservePatch(account, {})).toEqual(account);
    expect(accountReservePatch(account, { reserveUntilReset: false })).toEqual({ id: 'a', reservePercent: 20 });
    expect(accountReservePatch(account, { reservePercent: 0 })).toEqual({ id: 'a', reservePercent: 0, reserveUntilReset: true });
  });
});
