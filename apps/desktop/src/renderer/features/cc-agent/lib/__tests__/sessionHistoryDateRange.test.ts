import { expect, it } from 'vitest';
import { resolveSessionHistoryDateRange } from '../sessionHistoryDateRange';

const midnight = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

it('treats empty dates as no range and keeps only the side-chat floor', () => {
  expect(resolveSessionHistoryDateRange({ from: '', to: '' })).toEqual({ kind: 'none' });
  expect(resolveSessionHistoryDateRange({ from: '', to: '', floorMs: 21 })).toEqual({ kind: 'none', fromMsInclusive: 21 });
});

it('covers whole local days: start at local midnight, end at the next local midnight', () => {
  expect(resolveSessionHistoryDateRange({ from: '2026-03-10', to: '2026-03-10' })).toEqual({
    kind: 'range', fromMsInclusive: midnight(2026, 3, 10), toMsExclusive: midnight(2026, 3, 11),
  });
  expect(resolveSessionHistoryDateRange({ from: '2026-03-10', to: '' })).toEqual({
    kind: 'range', fromMsInclusive: midnight(2026, 3, 10),
  });
  expect(resolveSessionHistoryDateRange({ from: '', to: '2026-12-31' })).toEqual({
    kind: 'range', toMsExclusive: midnight(2027, 1, 1),
  });
});

it('uses calendar days rather than fixed 24 hour spans across daylight saving changes', () => {
  for (const day of ['2026-03-08', '2026-03-29', '2026-10-25', '2026-11-01'] as const) {
    const [y, m, d] = day.split('-').map(Number);
    const resolved = resolveSessionHistoryDateRange({ from: day, to: day });
    expect(resolved).toEqual({ kind: 'range', fromMsInclusive: midnight(y, m, d), toMsExclusive: midnight(y, m, d + 1) });
    if (resolved.kind !== 'range') continue;
    const end = new Date(resolved.toMsExclusive!);
    expect([end.getHours(), end.getMinutes(), end.getDate()]).toEqual([0, 0, new Date(y, m - 1, d + 1).getDate()]);
  }
  if (Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/Los_Angeles') {
    const hours = (day: string) => {
      const range = resolveSessionHistoryDateRange({ from: day, to: day });
      return range.kind === 'range' ? (range.toMsExclusive! - range.fromMsInclusive!) / 3_600_000 : null;
    };
    expect([hours('2026-03-08'), hours('2026-03-10'), hours('2026-11-01')]).toEqual([23, 24, 25]);
  }
});

it('reports an inverted or malformed range without producing bounds', () => {
  expect(resolveSessionHistoryDateRange({ from: '2026-03-11', to: '2026-03-10' })).toEqual({ kind: 'inverted' });
  expect(resolveSessionHistoryDateRange({ from: '2026-13-40', to: '' })).toEqual({ kind: 'none' });
  expect(resolveSessionHistoryDateRange({ from: 'yesterday', to: '2026-02-30' })).toEqual({ kind: 'none' });
});

it('intersects the chosen days with the side-chat floor', () => {
  const floor = midnight(2026, 3, 10) + 9 * 3_600_000;
  expect(resolveSessionHistoryDateRange({ from: '2026-03-10', to: '2026-03-10', floorMs: floor })).toEqual({
    kind: 'range', fromMsInclusive: floor, toMsExclusive: midnight(2026, 3, 11),
  });
  expect(resolveSessionHistoryDateRange({ from: '2026-03-11', to: '', floorMs: floor })).toEqual({
    kind: 'range', fromMsInclusive: midnight(2026, 3, 11),
  });
  expect(resolveSessionHistoryDateRange({ from: '', to: '2026-03-09', floorMs: floor })).toEqual({
    kind: 'range', fromMsInclusive: floor, toMsExclusive: midnight(2026, 3, 10),
  });
});
