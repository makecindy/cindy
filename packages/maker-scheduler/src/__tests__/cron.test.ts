import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { parseCron, nextRun, cronToHuman, fromWallClock, wallClock, type WallClock } from '../engine/cron.js';

describe('parseCron', () => {
  it('expands */5 in minute field', () => {
    const p = parseCron('*/5 * * * *');
    expect(p.minute).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
    expect(p.hour.length).toBe(24);
    expect(p.dayOfMonth.length).toBe(31);
  });

  it('expands range with step "0-30/10"', () => {
    const p = parseCron('0-30/10 * * * *');
    expect(p.minute).toEqual([0, 10, 20, 30]);
  });

  it('parses comma-separated values', () => {
    const p = parseCron('5,15,45 * * * *');
    expect(p.minute).toEqual([5, 15, 45]);
  });

  it('parses 1-5 in dayOfWeek', () => {
    const p = parseCron('0 9 * * 1-5');
    expect(p.dayOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(p.dowRestricted).toBe(true);
    expect(p.domRestricted).toBe(false);
  });

  it('treats dayOfWeek 7 as Sunday (=0)', () => {
    const p = parseCron('0 0 * * 7');
    expect(p.dayOfWeek).toEqual([0]);
  });

  it('expands dayOfWeek steps through the Sunday alias 7', () => {
    expect(parseCron('0 0 * * 7/2').dayOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * 5/2').dayOfWeek).toEqual([0, 5]);
  });

  it('rejects out-of-range minute', () => {
    expect(() => parseCron('60 * * * *')).toThrow();
  });

  it('rejects wrong field count', () => {
    expect(() => parseCron('* * * *')).toThrow();
    expect(() => parseCron('* * * * * *')).toThrow();
  });

  it('rejects malformed numeric field segments instead of partially parsing them', () => {
    expect(() => parseCron('5abc * * * *')).toThrow();
    expect(() => parseCron('*/5abc * * * *')).toThrow();
    expect(() => parseCron('1-2-3 * * * *')).toThrow();
    expect(() => parseCron('1/2/3 * * * *')).toThrow();
  });
});

describe('nextRun', () => {
  it('every 5 minutes (UTC) — from 12:03 → 12:05', () => {
    const from = Date.UTC(2026, 0, 1, 12, 3, 0);
    const next = nextRun('*/5 * * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 12, 5, 0));
  });

  it('every 5 minutes (UTC) — from 12:05:00 boundary → 12:10', () => {
    // Boundary case: at 12:05:00.000 the *current* fire would have been at 12:05.
    // nextRun should return the *next* one, i.e., 12:10.
    const from = Date.UTC(2026, 0, 1, 12, 5, 0);
    const next = nextRun('*/5 * * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 12, 10, 0));
  });

  it('weekday 9am Asia/Shanghai (UTC+8) — Friday 10:00 CST → Monday 09:00 CST', () => {
    // 2026-01-02 is Friday. 10:00 CST = 02:00 UTC.
    // Next 9am on weekday is Monday 2026-01-05 09:00 CST = 01:00 UTC.
    const from = Date.UTC(2026, 0, 2, 2, 0, 0);
    const next = nextRun('0 9 * * 1-5', from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 0, 5, 1, 0, 0));
  });

  it('Feb 27 14:30 UTC — from 2026-02-28 → 2027-02-27 14:30 UTC', () => {
    const from = Date.UTC(2026, 1, 28, 0, 0, 0);
    const next = nextRun('30 14 27 2 *', from, 'UTC');
    expect(next).toBe(Date.UTC(2027, 1, 27, 14, 30, 0));
  });

  it('every 30 minutes — from 14:45 wraps to 15:00 (regression: not 16:00)', () => {
    // After app restart at 14:45 with "*/30 * * * *", the next fire must be 15:00,
    // not 16:00. Earlier code added +2h when wrapping minutes into the next hour,
    // skipping the 15:00 slot entirely.
    const from = Date.UTC(2026, 0, 1, 14, 45, 0);
    const next = nextRun('*/30 * * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 15, 0, 0));
  });

  it('every 30 minutes Asia/Shanghai — from 14:45 local wraps to 15:00 local', () => {
    // 14:45 CST = 06:45 UTC. Next fire 15:00 CST = 07:00 UTC.
    const from = Date.UTC(2026, 0, 1, 6, 45, 0);
    const next = nextRun('*/30 * * * *', from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 0, 1, 7, 0, 0));
  });

  // --- restart-recovery coverage for the 6 UI schedule modes ---
  // Each test simulates "user opens app at <time>" → engine recomputes nextFireAt
  // from now() and persists it back. Verifies all 6 modes land on the right next slot.

  it('Hourly mode (every 2h): restart at 14:45 → 16:00', () => {
    // `0 */2 * * *` → minute=[0], hour=[0,2,4,...,22]
    const from = Date.UTC(2026, 0, 1, 14, 45, 0);
    const next = nextRun('0 */2 * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 16, 0, 0));
  });

  it('Hourly mode (every 3h): restart at 14:45 → 15:00', () => {
    // hour=[0,3,6,9,12,15,18,21]; 14 not in list, next is 15 — same day
    const from = Date.UTC(2026, 0, 1, 14, 45, 0);
    const next = nextRun('0 */3 * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 15, 0, 0));
  });

  it('Daily 09:00 — restart at 14:45 → tomorrow 09:00', () => {
    const from = Date.UTC(2026, 0, 1, 14, 45, 0);
    const next = nextRun('0 9 * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 2, 9, 0, 0));
  });

  it('Daily 09:00 — restart at 06:30 → today 09:00', () => {
    const from = Date.UTC(2026, 0, 1, 6, 30, 0);
    const next = nextRun('0 9 * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
  });

  it('Daily 09:00 — restart exactly at 09:00:00 → tomorrow 09:00 (boundary)', () => {
    // Cron resolution is 1 min; nextRun snaps fromMs to the next minute boundary,
    // so a fire scheduled FOR 09:00 won't be re-issued — it would have fired
    // already by tick(). The next slot is tomorrow.
    const from = Date.UTC(2026, 0, 1, 9, 0, 0);
    const next = nextRun('0 9 * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 2, 9, 0, 0));
  });

  it('Weekdays 09:00 — restart Friday 14:45 → Monday 09:00', () => {
    // 2026-01-02 is Friday. Sat (3rd) and Sun (4th) skipped → Mon 5th.
    const from = Date.UTC(2026, 0, 2, 14, 45, 0);
    const next = nextRun('0 9 * * 1-5', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 5, 9, 0, 0));
  });

  it('Weekdays 09:00 — restart Saturday 03:00 → Monday 09:00', () => {
    // 2026-01-03 Sat. Day-wrap until Monday.
    const from = Date.UTC(2026, 0, 3, 3, 0, 0);
    const next = nextRun('0 9 * * 1-5', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 5, 9, 0, 0));
  });

  it('Weekly Mon 09:00 — restart Monday 09:30 → next Monday 09:00', () => {
    // 2026-01-05 Mon 09:30. Already past today's 09:00 → next Mon (Jan 12).
    const from = Date.UTC(2026, 0, 5, 9, 30, 0);
    const next = nextRun('0 9 * * 1', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 12, 9, 0, 0));
  });

  it('Monthly day-15 09:00 — restart on 20th at 14:45 → next-month 15th 09:00', () => {
    const from = Date.UTC(2026, 0, 20, 14, 45, 0);
    const next = nextRun('0 9 15 * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 1, 15, 9, 0, 0));
  });

  it('Monthly day-15 09:00 — restart on 10th at 06:00 → same-month 15th 09:00', () => {
    const from = Date.UTC(2026, 0, 10, 6, 0, 0);
    const next = nextRun('0 9 15 * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 15, 9, 0, 0));
  });

  it('Monthly day-31 — Feb gets skipped, lands on Mar 31', () => {
    // 31st of every month: Feb has no 31st, so we walk through Feb 1..28 (or 29) day-wraps.
    const from = Date.UTC(2026, 1, 1, 0, 0, 0); // Feb 1 00:00
    const next = nextRun('0 9 31 * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 2, 31, 9, 0, 0)); // Mar 31 09:00
  });

  it('crosses DST start in America/New_York (2026-03-08)', () => {
    // DST starts 2026-03-08 02:00 EST → 03:00 EDT.
    // cron "0 12 * * *" — daily noon local.
    // EST offset: UTC-5; EDT offset: UTC-4.
    // 2026-03-07 12:00 EST = 17:00 UTC. We start just after that.
    // Next fire: 2026-03-08 12:00 EDT = 16:00 UTC.
    const from = Date.UTC(2026, 2, 7, 17, 0, 1);
    const next = nextRun('0 12 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 2, 8, 16, 0, 0));
  });

  it('crosses DST end in America/New_York (2026-11-01)', () => {
    // DST ends 2026-11-01 02:00 EDT → 01:00 EST.
    // cron "0 12 * * *" — daily noon local.
    // 2026-10-31 12:00 EDT = 16:00 UTC. We start just after that.
    // Next fire: 2026-11-01 12:00 EST = 17:00 UTC.
    const from = Date.UTC(2026, 9, 31, 16, 0, 1);
    const next = nextRun('0 12 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 10, 1, 17, 0, 0));
  });

  it('DST fall-back overlap: from inside the repeated hour never yields a past instant', () => {
    // 2026-11-01 06:31:30Z = 01:31:30 EST — the SECOND pass of the repeated
    // 01:xx hour (02:00 EDT → 01:00 EST at 06:00Z). Wall 01:45 occurs at both
    // 05:45Z (EDT) and 06:45Z (EST); resolving ambiguity to the earlier
    // occurrence returned 05:45Z — 46min in the past — which the scheduler
    // treated as due and re-fired the finished schedule every tick.
    const from = Date.UTC(2026, 10, 1, 6, 31, 30);
    const next = nextRun('45 1 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 10, 1, 6, 45, 0));
    expect(next).toBeGreaterThan(from);
  });

  it('DST fall-back overlap: minute-wrap branch also stays in the future', () => {
    // Same geometry, but the current minute (31) is past the target (10), so
    // nextRun takes the wrap-into-next-hour branch through wall 02:00.
    const from = Date.UTC(2026, 10, 1, 6, 31, 30);
    const next = nextRun('10 1 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 10, 2, 6, 10, 0));
    expect(next).toBeGreaterThan(from);
  });

  // 测试价值
  // - 生产入口与可观察结果：nextRun 返回下一个 cron 壁钟槽位；scheduler 会用它重排 nextFireAt。
  // - Bug／规则依据：#5924；亚小时 DST 回拨时 nextRun 必须严格晚于 from。
  // - 现有覆盖缺口：既有纽约整小时回拨只覆盖重复段内的单个分钟，未覆盖 Lord Howe 的 30 分钟回拨与分钟 wrap。
  // - 最小失败输入：2026-04-05 Australia/Lord_Howe 回拨日，from 位于重复 01:xx 壁钟小时。
  // - tier：unit；直接调用公开 nextRun，无外部 I/O。
  // - 实测耗时：随现有 cron.test.ts 定向运行记录在 PR 验证项。
  it('Lord Howe 亚小时回拨：分钟 wrap 保留未来重复段并严格向前', () => {
    const tz = 'Australia/Lord_Howe';
    const cases = [
      ['23 1 * * *', Date.UTC(2026, 3, 4, 14, 23, 13), Date.UTC(2026, 3, 5, 14, 53, 0)],
      ['0 * * * *', Date.UTC(2026, 3, 4, 14, 0, 21), Date.UTC(2026, 3, 4, 15, 30, 0)],
      ['0,45 1 * * *', Date.UTC(2026, 3, 4, 14, 50, 30), Date.UTC(2026, 3, 4, 15, 15, 0)],
      ['45 1 * * *', Date.UTC(2026, 3, 4, 14, 50, 30), Date.UTC(2026, 3, 4, 15, 15, 0)],
    ] as const;
    for (const [expr, from, expected] of cases) {
      const next = nextRun(expr, from, tz);
      expect(next, expr).toBe(expected);
      expect(next, expr).toBeGreaterThan(from);
    }
  });

  it('Lord Howe 亚小时跳时：不存在的整点直接前进到下一合法小时', () => {
    const from = Date.UTC(2026, 9, 3, 15, 29, 0); // local 2026-10-04 01:59, next is 02:30
    const next = nextRun('0 * * * *', from, 'Australia/Lord_Howe');
    expect(next).toBe(Date.UTC(2026, 9, 3, 16, 0, 0)); // local 03:00 after the 30m gap
    expect(next).toBeGreaterThan(from);
  });

  it('DST fall-back overlap: ambiguous wall time resolves to the later occurrence', () => {
    // 01:00 on 2026-11-01 in NY exists twice (05:00Z EDT and 06:00Z EST).
    expect(fromWallClock(2026, 11, 1, 1, 0, 'America/New_York'))
      .toBe(Date.UTC(2026, 10, 1, 6, 0, 0));
    // Southern-hemisphere geometry (guess lands post-transition):
    // 2026-04-05 02:30 in Sydney exists twice (15:30Z AEDT and 16:30Z AEST).
    expect(fromWallClock(2026, 4, 5, 2, 30, 'Australia/Sydney'))
      .toBe(Date.UTC(2026, 3, 4, 16, 30, 0));
  });

  it('DST spring-forward gap: nonexistent wall time clamps past the transition', () => {
    // 02:30 on 2026-03-08 in NY does not exist (02:00 EST → 03:00 EDT).
    // The post-transition reading is 03:30 EDT = 07:30Z.
    expect(fromWallClock(2026, 3, 8, 2, 30, 'America/New_York'))
      .toBe(Date.UTC(2026, 2, 8, 7, 30, 0));
    // Sydney gap: 2026-10-04 02:30 AEST doesn't exist (→ 03:00 AEDT); the
    // post-transition reading is 03:30 AEDT = Oct 3 16:30Z.
    expect(fromWallClock(2026, 10, 4, 2, 30, 'Australia/Sydney'))
      .toBe(Date.UTC(2026, 9, 3, 16, 30, 0));
  });

  it('DST spring-forward gap: hourly cron terminates instead of exhausting the iteration limit', () => {
    // cron "0 2 * * *" can never match wall 02:00 on 2026-03-08 in NY. Before
    // the gap clamp this looped MAX_ITERATIONS times (~4.4s of blocking Intl
    // calls) and threw, quarantining the schedule. The missing slot is skipped:
    // the fire lands on the next day's 02:00 EDT.
    const next = nextRun('0 2 * * *', Date.UTC(2026, 2, 8, 5, 0, 0), 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 2, 9, 6, 0, 0));
    const nextHalf = nextRun('30 2 * * *', Date.UTC(2026, 2, 8, 4, 0, 0), 'America/New_York');
    expect(nextHalf).toBe(Date.UTC(2026, 2, 9, 6, 30, 0));
  });

  // 测试价值
  // - 生产入口与可观察结果：nextRun 返回 scheduler 写入 nextFireAt 的下一槽位；漏掉的槽位整轮不触发。
  // - Bug／规则依据：fromWallClock 约定重复壁钟取较晚一次、不存在的壁钟不触发，nextRun 应返回满足该约定的最早槽位。
  // - 现有覆盖缺口：既有用例只覆盖 from 位于重复段第二遍、整小时 gap 且请求恰为 gap 起点；未覆盖 from 位于第一遍、
  //   Chatham 的 :45 gap、Troll 的两小时 gap。
  // - 最小失败输入：见下表，均由 fast-check 在 2026 年全部 IANA 时区的切换点附近找到后手工缩小。
  // - tier：unit；直接调用公开 nextRun，无外部 I/O。
  it('DST 切换附近不跳过合法槽位，也不在重复段第一遍提前触发', () => {
    const cases = [
      // from 在伦敦回拨的第一遍 01:37 BST：01:00 GMT..01:35 GMT 都还没到，旧实现跳到 01:40 GMT。
      ['*/5 1 * * *', 'Europe/London', '2026-10-25T00:37:36Z', '2026-10-25T01:00:00Z'],
      // 第一遍 03:15 CHADT 会在 03:15 CHAST 再出现一次，按约定只在较晚一次触发。
      ['15,45 3 * * *', 'Pacific/Chatham', '2026-04-04T13:29:16Z', '2026-04-04T14:30:00Z'],
      // Chatham 02:45 跳到 03:45：03:00 夹到 04:00 再加一小时，旧实现跳过整个 04 点。
      ['0-10 * * * *', 'Pacific/Chatham', '2026-09-26T13:59:59Z', '2026-09-26T14:15:00Z'],
      // 同一 gap：03:45..03:59 存在，旧实现把 03:00 夹到 04:00 后改到次日。
      ['45 3 * * *', 'Pacific/Chatham', '2026-09-26T13:30:00Z', '2026-09-26T14:00:00Z'],
      // Troll 01:00 跳到 03:00：旧实现把 02:00 夹到 04:00，跳过整个 03 点。
      ['10 2-3 * * *', 'Antarctica/Troll', '2026-03-28T23:17:23Z', '2026-03-29T01:10:00Z'],
    ] as const;
    for (const [expr, tz, from, expected] of cases) {
      expect(new Date(nextRun(expr, Date.parse(from), tz)).toISOString(), `${expr} ${tz}`).toBe(
        new Date(expected).toISOString(),
      );
    }
  });

  it('every-minute cron never moves backwards across both 2026 NY transition days', () => {
    for (const dayStart of [Date.UTC(2026, 2, 8), Date.UTC(2026, 10, 1)]) {
      let cur = dayStart;
      for (let i = 0; i < 2000; i++) {
        const next = nextRun('* * * * *', cur, 'America/New_York');
        expect(next).toBeGreaterThan(cur);
        cur = next;
      }
    }
  });
});

// Property (fast-check) for nextRun's contract around DST edges, against an
// oracle that does not use the walker: scan every minute after `from` and take
// the first one whose wall clock matches the expression and that is the last
// instant reading that wall minute (so a repeated minute counts at its later
// occurrence and a missing one never counts). "Last instant" is decided
// directly from wallClock by looking up to three hours ahead, not through
// fromWallClock. `from` is drawn near a real 2026 transition (mostly 3h before
// to 1h after, otherwise within 6h) in zones with whole-hour, half-hour,
// 45-minute and two-hour shifts. Against the pre-fix walker the default run
// count fails about 6 times in 10; the fixed cases above pin the minimal ones.
// Checked: result > from, result matches, result is the oracle's first slot
// (no skipped slot) whenever that slot lies within 30h. Found the bugs fixed in
// the "DST 切换附近不跳过合法槽位" test. tier: unit, pure; 120 runs ≈ 0.5s.
// INVARIANT_RUNS=20000 (all IANA zones, see report) also passes.
describe('nextRun DST property', () => {
  const TRANSITIONS = [
    ['America/New_York', '2026-03-08T07:00Z'],
    ['America/New_York', '2026-11-01T06:00Z'],
    ['Europe/London', '2026-03-29T01:00Z'],
    ['Europe/London', '2026-10-25T01:00Z'],
    ['America/St_Johns', '2026-03-08T05:30Z'],
    ['America/St_Johns', '2026-11-01T04:30Z'],
    ['America/Santiago', '2026-04-05T03:00Z'],
    ['America/Santiago', '2026-09-06T04:00Z'],
    ['America/Havana', '2026-03-08T05:00Z'],
    ['America/Havana', '2026-11-01T05:00Z'],
    ['Australia/Lord_Howe', '2026-04-04T15:00Z'],
    ['Australia/Lord_Howe', '2026-10-03T15:30Z'],
    ['Pacific/Chatham', '2026-04-04T14:00Z'],
    ['Pacific/Chatham', '2026-09-26T14:00Z'],
    ['Antarctica/Troll', '2026-03-29T01:00Z'],
    ['Antarctica/Troll', '2026-10-25T01:00Z'],
  ] as const;
  const sameMinute = (a: WallClock, b: WallClock) =>
    a.y === b.y && a.mo === b.mo && a.d === b.d && a.h === b.h && a.mi === b.mi;
  const matches = (cron: ReturnType<typeof parseCron>, w: WallClock) => {
    const dom = cron.dayOfMonth.includes(w.d);
    const dow = cron.dayOfWeek.includes(w.dow);
    const day =
      cron.domRestricted && cron.dowRestricted ? dom || dow : cron.domRestricted ? dom : cron.dowRestricted ? dow : true;
    return cron.minute.includes(w.mi) && cron.hour.includes(w.h) && cron.month.includes(w.mo) && day;
  };
  const isLastOccurrence = (ms: number, tz: string, w: WallClock) =>
    ![15, 30, 45, 60, 90, 120, 180].some((ahead) => sameMinute(wallClock(ms + ahead * 60_000, tz), w));

  it('returns the first matching wall-clock slot after from, never earlier and never skipping one', () => {
    const field = (values: string[]) => fc.constantFrom(...values);
    fc.assert(
      fc.property(
        field(['*', '*/5', '*/15', '*/30', '0', '10', '30', '45', '50', '59', '0,30', '15,45', '0-10']),
        field(['*', '*', '0', '1', '2', '3', '1,2,3', '2-3', '*/2', '0,12', '23']),
        field(['*', '*', '*', '1', '15', '1-7', '4,5']),
        field(['*', '*', '*', '0', '1-5', '6']),
        fc.constantFrom(...TRANSITIONS),
        fc.oneof(
          { weight: 3, arbitrary: fc.integer({ min: -3 * 3600_000, max: 3600_000 }) },
          { weight: 1, arbitrary: fc.integer({ min: -6 * 3600_000, max: 6 * 3600_000 }) },
        ),
        (minute, hour, dom, dow, [tz, transition], offset) => {
          const expr = `${minute} ${hour} ${dom} * ${dow}`;
          const cron = parseCron(expr);
          const from = Date.parse(transition) + offset;
          const next = nextRun(expr, from, tz);
          const nextWall = wallClock(next, tz);
          expect(next).toBeGreaterThan(from);
          expect(next % 60_000).toBe(0);
          expect(matches(cron, nextWall)).toBe(true);
          expect(isLastOccurrence(next, tz, nextWall)).toBe(true);
          const horizon = Math.min(next, from + 30 * 3600_000);
          for (let t = Math.floor(from / 60_000) * 60_000 + 60_000; t < horizon; t += 60_000) {
            const w = wallClock(t, tz);
            if (matches(cron, w) && isLastOccurrence(t, tz, w)) {
              throw new Error(`${expr} in ${tz} from ${new Date(from).toISOString()} skipped ${new Date(t).toISOString()}`);
            }
          }
        },
      ),
      { numRuns: Number(process.env.INVARIANT_RUNS ?? 120) },
    );
  });
});

describe('cronToHuman', () => {
  it('prebakes common patterns', () => {
    expect(cronToHuman('* * * * *')).toBe('Every minute');
    expect(cronToHuman('*/5 * * * *')).toBe('Every 5 minutes');
    expect(cronToHuman('0 * * * *')).toBe('Every hour');
  });

  it('formats time-of-day', () => {
    expect(cronToHuman('0 9 * * *')).toContain('At 09:00');
  });

  it('mentions weekdays', () => {
    const s = cronToHuman('0 9 * * 1-5');
    expect(s).toContain('At 09:00');
    expect(s).toContain('Mon');
    expect(s).toContain('Fri');
  });

  it('falls back to expr on parse error', () => {
    expect(cronToHuman('not a cron')).toBe('not a cron');
  });
});
