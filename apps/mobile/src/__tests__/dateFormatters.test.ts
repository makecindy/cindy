import { afterEach, expect, it, vi } from 'vitest';
import { clearPresentationDateFormatters, formatPresentationDate, formatPresentationTime, formatShortMonthDay } from '@/i18n/dateFormatters';

afterEach(() => { vi.restoreAllMocks(); clearPresentationDateFormatters(); });

it('reuses date/time formatters across large histories without caching their output', () => {
  const NativeFormatter = Intl.DateTimeFormat;
  const dates = Array.from({ length: 200 }, (_, i) => new Date(Date.UTC(2026, 0, 1, 0, i)));
  const date = new NativeFormatter('zh-CN');
  const time = new NativeFormatter('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const constructor = vi.spyOn(Intl, 'DateTimeFormat');
  for (const value of dates) {
    expect(formatPresentationDate(value, 'zh-CN')).toBe(date.format(value));
    expect(formatPresentationTime(value, 'zh-CN')).toBe(time.format(value));
  }
  expect(constructor).toHaveBeenCalledTimes(2);
  expect(formatPresentationDate(dates[0], 'en')).toBe(new NativeFormatter('en').format(dates[0]));
  expect(constructor).toHaveBeenCalledTimes(3);
  clearPresentationDateFormatters();
  formatPresentationDate(dates[0], 'en');
  expect(constructor).toHaveBeenCalledTimes(4);
});

it('formats short month-day dates with one formatter that keeps the device locale', () => {
  const NativeFormatter = Intl.DateTimeFormat;
  const nativeToLocalDateString = Date.prototype.toLocaleDateString;
  const options = { month: 'short', day: 'numeric' } as const;
  const dates = [new Date('2026-12-01T10:00:00Z'), new Date('2026-07-04T23:30:00Z'), new Date(0)];
  const base = dates.map(date => nativeToLocalDateString.call(date, undefined, options));
  expect(base).toEqual(dates.map(date => new NativeFormatter(undefined, options).format(date)));
  const constructor = vi.spyOn(Intl, 'DateTimeFormat');
  const toLocaleDateString = vi.spyOn(Date.prototype, 'toLocaleDateString');

  expect(dates.map(date => formatShortMonthDay(date))).toEqual(base);
  expect(dates.map(date => formatShortMonthDay(date))).toEqual(base);
  expect(constructor).toHaveBeenCalledTimes(1);
  expect(constructor.mock.instances[0].resolvedOptions()).toEqual(new NativeFormatter(undefined, options).resolvedOptions());
  expect(toLocaleDateString).not.toHaveBeenCalled();

  formatPresentationDate(dates[0], 'en');
  expect(formatShortMonthDay(dates[1])).toBe(base[1]);
  expect(constructor).toHaveBeenCalledTimes(3);
});
