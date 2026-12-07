import fc from 'fast-check';
import { describe, it, expect } from 'vitest';
import {
  tryParseMonthlyPreset,
  nextMonthlyFire,
  nextCronOrMonthlyFire,
} from '../engine/monthlyClamp.js';

describe('tryParseMonthlyPreset', () => {
  it('parses canonical monthly preset `MM HH D * *`', () => {
    expect(tryParseMonthlyPreset('0 9 31 * *')).toEqual({ minute: 0, hour: 9, day: 31 });
    expect(tryParseMonthlyPreset('30 14 1 * *')).toEqual({ minute: 30, hour: 14, day: 1 });
  });

  it('rejects when DOW is restricted (would be a weekly variant)', () => {
    expect(tryParseMonthlyPreset('0 9 31 * 1')).toBeNull();
    expect(tryParseMonthlyPreset('0 9 31 * 1-5')).toBeNull();
  });

  it('rejects when month is restricted', () => {
    expect(tryParseMonthlyPreset('0 9 31 1 *')).toBeNull();
    expect(tryParseMonthlyPreset('0 9 31 */2 *')).toBeNull();
  });

  it('rejects daily / weekly patterns', () => {
    expect(tryParseMonthlyPreset('0 9 * * *')).toBeNull();
    expect(tryParseMonthlyPreset('0 9 * * 1')).toBeNull();
  });

  it('rejects DOM lists/ranges (custom territory, keep standard cron semantics)', () => {
    expect(tryParseMonthlyPreset('0 9 1,15 * *')).toBeNull();
    expect(tryParseMonthlyPreset('0 9 1-5 * *')).toBeNull();
    expect(tryParseMonthlyPreset('0 9 */7 * *')).toBeNull();
  });

  it('rejects out-of-range fields', () => {
    expect(tryParseMonthlyPreset('60 9 31 * *')).toBeNull();
    expect(tryParseMonthlyPreset('0 24 31 * *')).toBeNull();
    expect(tryParseMonthlyPreset('0 9 32 * *')).toBeNull();
    expect(tryParseMonthlyPreset('0 9 0 * *')).toBeNull();
  });
});

describe('nextMonthlyFire', () => {
  // Use Asia/Shanghai (UTC+8, no DST) for most cases — matches default UI timezone.

  it('day=31 from mid-Jan → fires this month (1/31)', () => {
    // 2026-01-15 12:00 CST
    const from = Date.UTC(2026, 0, 15, 4, 0); // 12:00 CST = 04:00 UTC
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    // Expect 2026-01-31 09:00 CST = 01:00 UTC
    expect(next).toBe(Date.UTC(2026, 0, 31, 1, 0));
  });

  it('day=31 from 1/31 09:00 sharp → next is 2/28 (clamp, non-leap year 2026)', () => {
    const from = Date.UTC(2026, 0, 31, 1, 0); // 09:00 CST sharp
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    // 2026-02-28 09:00 CST
    expect(next).toBe(Date.UTC(2026, 1, 28, 1, 0));
  });

  it('day=31 from 2/15 → 2/28 (clamp, non-leap)', () => {
    const from = Date.UTC(2026, 1, 15, 4, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 1, 28, 1, 0));
  });

  it('day=31 from 4/15 → 4/30 (clamp, 30-day month)', () => {
    const from = Date.UTC(2026, 3, 15, 4, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 3, 30, 1, 0));
  });

  it('day=31 from 4/30 09:00 sharp → 5/31 (next month has 31)', () => {
    const from = Date.UTC(2026, 3, 30, 1, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 4, 31, 1, 0));
  });

  it('day=29 in leap-year Feb (2024) → fires 2/29', () => {
    // 2024-02-15 12:00 CST
    const from = Date.UTC(2024, 1, 15, 4, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 29 }, from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2024, 1, 29, 1, 0));
  });

  it('day=29 in non-leap Feb (2026) → fires 2/28 (clamp)', () => {
    const from = Date.UTC(2026, 1, 15, 4, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 29 }, from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 1, 28, 1, 0));
  });

  it('year rollover: day=31 from 12/31 09:00 sharp → 1/31 next year', () => {
    const from = Date.UTC(2026, 11, 31, 1, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2027, 0, 31, 1, 0));
  });

  it('day=1 always fires on the 1st (no clamp ever needed)', () => {
    const from = Date.UTC(2026, 0, 1, 1, 0); // 09:00 CST sharp on 1st
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 1 }, from, 'Asia/Shanghai');
    // sharp boundary skips to next month's 1st
    expect(next).toBe(Date.UTC(2026, 1, 1, 1, 0));
  });

  it('respects timezone: day=31 09:00 in UTC vs Asia/Shanghai differ by 8h', () => {
    const from = Date.UTC(2026, 0, 15, 0, 0);
    const utc = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'UTC');
    const cst = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    expect(utc).toBe(Date.UTC(2026, 0, 31, 9, 0));
    expect(cst).toBe(Date.UTC(2026, 0, 31, 1, 0));
  });
});

describe('nextCronOrMonthlyFire (dispatch)', () => {
  it('routes monthly preset through clamp algorithm', () => {
    const from = Date.UTC(2026, 1, 15, 4, 0);
    const result = nextCronOrMonthlyFire('0 9 31 * *', from, 'Asia/Shanghai');
    // Monthly preset clamp: Feb 28 (non-leap) at 09:00 CST
    expect(result).toBe(Date.UTC(2026, 1, 28, 1, 0));
  });

  it('falls back to standard cron for non-preset shapes', () => {
    // `0 9 * * *` daily → not a monthly preset, goes through nextRun
    const from = Date.UTC(2026, 0, 15, 4, 0); // 12:00 CST
    const result = nextCronOrMonthlyFire('0 9 * * *', from, 'Asia/Shanghai');
    // next 09:00 CST after 12:00 CST = next day 09:00 CST
    expect(result).toBe(Date.UTC(2026, 0, 16, 1, 0));
  });

  it('falls back to standard cron for custom DOM lists (no clamp)', () => {
    // `0 9 31 * *` would clamp; `0 9 1,31 * *` is custom and stays vixie-cron
    const from = Date.UTC(2026, 1, 15, 4, 0); // mid-Feb
    const result = nextCronOrMonthlyFire('0 9 1,31 * *', from, 'Asia/Shanghai');
    // Standard cron: Feb has no 31, Feb 1 already past → next is March 1 09:00 CST
    expect(result).toBe(Date.UTC(2026, 2, 1, 1, 0));
  });

  it('monthly preset in the DST fall-back overlap does not skip the month', () => {
    // 2026-11-01 06:31Z = 01:31 EST (second pass of the repeated 01:xx hour).
    // `45 1 1 * *` fires at wall 01:45 on the 1st; the earlier occurrence
    // (05:45Z) is in the past, which used to push the fire to Dec 1 and skip
    // November entirely.
    const from = Date.UTC(2026, 10, 1, 6, 31, 0);
    const result = nextCronOrMonthlyFire('45 1 1 * *', from, 'America/New_York');
    expect(result).toBe(Date.UTC(2026, 10, 1, 6, 45, 0));
  });
});

// ---------------------------------------------------------------------------
// Properties from fix history
//
// 测试价值
// - 生产入口与可观察结果：nextMonthlyFire（经 nextCronOrMonthlyFire 被 scheduler 写成 nextFireAt）。
//   返回过去时刻 = 已跑完的月度任务每个 tick 重跑；跳到下个月 = 用户这个月漏跑。
// - Bug／规则依据：25a437cc041（#4972：DST 回拨重复段里重排时 fromWallClock 取了较早一次，
//   月度 preset 因此「跳过整个月」）；monthlyClamp 的 clamp 语义（31 号在小月落到月末）。
// - 现有覆盖缺口：上面的样例集中在 Asia/Shanghai（无 DST）与单个 NY 时刻；这里对任意配置日 ×
//   DST 时区 × 转换点附近起点断言「严格未来、落在 clamp 后的那一天、不跳过本月仍在未来的槽位」。
// - 最小失败输入：revert 25a437cc041 后 fast-check 收缩到 NY 回拨日重复的 01:xx 小时内起点。
// - tier：unit；纯 Intl 计算，固定 seed。
// - 实测耗时：整文件定向运行 < 1.5s。
// ---------------------------------------------------------------------------

const MC_TZS = ['America/New_York', 'Europe/London', 'Australia/Sydney', 'Australia/Lord_Howe', 'America/St_Johns', 'Asia/Shanghai'] as const;

const mcFormatters = new Map<string, Intl.DateTimeFormat>();
function mcWall(epochMs: number, tz: string): [number, number, number, number, number] {
  let f = mcFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    mcFormatters.set(tz, f);
  }
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(epochMs)) o[p.type] = p.value;
  return [Number(o.year), Number(o.month), Number(o.day), Number(o.hour) % 24, Number(o.minute)];
}
const dim = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
const lexLE = (a: number[], b: number[]) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return true;
};

/** 2026 DST transition instants (found by bisection on the zone's UTC offset). */
function mcTransitions(tz: string): number[] {
  const off = (t: number) => {
    const [y, mo, d, h, mi] = mcWall(t, tz);
    return Date.UTC(y, mo - 1, d, h, mi) - Math.floor(t / 60_000) * 60_000;
  };
  const out: number[] = [];
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 86_400_000) {
    if (off(t) === off(t + 86_400_000)) continue;
    let [lo, hi] = [t, t + 86_400_000];
    while (hi - lo > 60_000) {
      const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000;
      if (off(mid) === off(lo)) lo = mid;
      else hi = mid;
    }
    out.push(hi);
  }
  return out;
}
const MC_TRANSITIONS = MC_TZS.flatMap((tz) => mcTransitions(tz).map((at) => ({ tz, at })));

describe('properties from fix history (monthly clamp)', () => {
  it('fires strictly in the future, on the clamped day, without skipping a still-future slot this month', () => {
    const fromArb = fc.oneof(
      {
        weight: 3,
        arbitrary: fc
          .tuple(fc.constantFrom(...MC_TRANSITIONS), fc.integer({ min: -3 * 3_600_000, max: 3 * 3_600_000 }))
          .map(([tr, delta]) => ({ tz: tr.tz as string, from: tr.at + delta })),
      },
      {
        weight: 1,
        arbitrary: fc
          .tuple(fc.constantFrom(...MC_TZS), fc.integer({ min: Date.UTC(2024, 0, 1), max: Date.UTC(2027, 11, 1) }))
          .map(([tz, from]) => ({ tz: tz as string, from })),
      },
    );
    const presetArb = fc.record({
      minute: fc.integer({ min: 0, max: 59 }),
      hour: fc.integer({ min: 0, max: 23 }),
      day: fc.integer({ min: 1, max: 31 }),
    });
    fc.assert(
      fc.property(
        presetArb,
        fromArb,
        // On transition days, aim the preset at the transition's own day and hour half the time.
        fc.boolean(),
        (preset, { tz, from }, aim) => {
          const p = { ...preset };
          if (aim) {
            const [, , d, h] = mcWall(from, tz);
            p.day = d;
            p.hour = h;
          }
          const next = nextMonthlyFire(p, from, tz);
          expect(next).toBeGreaterThan(from);
          // Same answer through the scheduler's unified entry.
          expect(nextCronOrMonthlyFire(`${p.minute} ${p.hour} ${p.day} * *`, from, tz)).toBe(next);
          const [y, mo, d] = mcWall(next, tz);
          expect(d).toBe(Math.min(p.day, dim(y, mo)));
          // No skipped month: if the fire is not in the starting wall month, this month's slot
          // must not have been after the starting wall minute.
          const start = mcWall(Math.floor(from / 60_000) * 60_000, tz);
          if (y * 12 + mo !== start[0] * 12 + start[1]) {
            expect(y * 12 + mo).toBe(start[0] * 12 + start[1] + 1);
            const slotThisMonth = [start[0], start[1], Math.min(p.day, dim(start[0], start[1])), p.hour, p.minute];
            expect(lexLE(slotThisMonth, start)).toBe(true);
          }
        },
      ),
      { seed: 0x4972, numRuns: 400 },
    );
  });
});
