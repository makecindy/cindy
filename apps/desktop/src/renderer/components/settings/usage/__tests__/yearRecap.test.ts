import { describe, expect, it } from 'vitest';
import { buildYearRecaps, formatRecapTokens, recapScenes } from '../yearRecap';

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

describe('recap display units', () => {
  it('keeps magnitude and unit together, including across a rounding boundary', () => {
    expect(formatRecapTokens(9_999, 'zh-CN')).toBe('9,999 tokens');
    expect(formatRecapTokens(10_000, 'zh-CN')).toBe('1 万 tokens');
    expect(formatRecapTokens(99_999_999, 'zh-CN')).toBe('1 亿 tokens');
    expect(formatRecapTokens(218_376_000_000, 'zh-CN')).toBe('2,183.76 亿 tokens');
    expect(formatRecapTokens(125_000_000, 'en')).toBe('125 M tokens');
  });

  it('formats active days, streaks, peak and total while preserving the exact value', () => {
    const [year] = recaps(['2026-06-01', 100_050_001], ['2026-06-02', 10], ['2026-06-10', 9]);
    const labels = {
      title: 'title',
      first: 'first',
      active: 'active',
      cache: 'cache',
      streak: 'streak',
      peak: 'peak',
    };
    const pages = recapScenes(year, 'zh-CN', labels);
    expect(pages.map((s) => s.value)).toEqual(['2026 年', '3 天', '2 天', '1 亿 tokens', '1 亿 tokens']);
    expect(pages[4].exact).toEqual('100,050,020 tokens');
    expect(pages[4].stats?.[0][1]).toEqual('3 天');
    expect(recapScenes(year, 'en', labels)[1].value).toBe('3 days');
  });
});
