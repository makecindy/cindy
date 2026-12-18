import { describe, expect, it } from 'vitest';
import { buildYearRecaps } from '../yearRecap';

function recaps(...records: [string, number][]) {
  return buildYearRecaps({
    todayKey: '2026-12-18',
    days: records.map(([day, tokens]) => ({
      day,
      tokens,
      money: { amount: 0, currency: 'USD', approximate: false, kind: 'actual-cost' },
    })),
  });
}

describe('year in review from recorded token usage', () => {
  it('counts dates once, sums duplicate days before ranking, and never carries streaks into January', () => {
    const [current, past] = recaps(
      ['2026-01-03', 9],
      ['2026-01-01', 3],
      ['2025-12-31', 20],
      ['2026-01-01', 6],
      ['2026-01-04', 2],
      ['2026-01-02', 0],
      ['2026-12-19', 1000],
    );
    expect(current).toMatchObject({
      year: 2026,
      first: '2026-01-01',
      through: '2026-12-18',
      total: 20,
      peak: { day: '2026-01-01', tokens: 9 },
      streak: { start: '2026-01-03', end: '2026-01-04', length: 2 },
    });
    expect(current.days.map((d) => d.ordinal)).toEqual([0, 2, 3]);
    expect(past).toMatchObject({ year: 2025, total: 20, through: '2025-12-31', streak: { length: 1 } });
  });

  it('handles leap days and the end of a month without local time offsets', () => {
    const [leap] = recaps(['2024-03-01', 10], ['2024-02-28', 9], ['2024-02-29', 7]);
    expect(leap.streak).toEqual({ start: '2024-02-28', end: '2024-03-01', length: 3 });
  });

  it('only reports cache reads if the model breakdown covers each daily total exactly', () => {
    const history = {
      todayKey: '2026-12-18',
      days: [
        {
          day: '2026-12-18',
          tokens: 21,
          money: { amount: 0, currency: 'USD', approximate: false, kind: 'actual-cost' },
        },
      ],
      modelDaily: [
        { day: '2026-12-18', tokens: 17, cacheReadTokens: 12 },
        { day: '2026-12-18', tokens: 4, cacheReadTokens: 2 },
      ],
    } as const;
    const build = (modelDaily: Array<{ day: string; tokens: number; cacheReadTokens?: number }>) =>
      buildYearRecaps({ ...history, days: [...history.days], modelDaily })[0];
    expect(build([...history.modelDaily])).toMatchObject({ total: 21, cacheRead: 14 });
    expect(build([history.modelDaily[0]]).cacheRead).toBeUndefined();
    expect(build([{ day: history.todayKey, tokens: 21 }]).cacheRead).toBeUndefined();
    expect(build([{ day: history.todayKey, tokens: 21, cacheReadTokens: 22 }]).cacheRead).toBeUndefined();
  });

  it('omits the entry for empty, invalid or future-only data', () => {
    expect(recaps(['2026-02-29', 1], ['2026-08-01', -1], ['2026-06-03', NaN], ['2027-01-01', 5])).toEqual([]);
  });
});
