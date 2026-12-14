import { describe, it, expect, vi } from 'vitest';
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
    const from = Date.UTC(2026, 0, 1, 12, 5, 0);
    const next = nextRun('*/5 * * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 12, 10, 0));
  });

  it('weekday 9am Asia/Shanghai (UTC+8) — Friday 10:00 CST → Monday 09:00 CST', () => {
    const from = Date.UTC(2026, 0, 2, 2, 0, 0);
    const next = nextRun('0 9 * * 1-5', from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 0, 5, 1, 0, 0));
  });

  it.each(['0 9 30-31 2 *', '0 9 31 4,6,9,11 *'])(
    'rejects impossible calendar dates before searching: %s',
    (expr) => {
      const format = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(() => {
        throw new Error('Unexpected wall-clock search');
      });
      try {
        expect(() => nextRun(expr, Date.UTC(2026, 1, 1), 'UTC')).toThrow(/no matching calendar date/);
        expect(format).not.toHaveBeenCalled();
      } finally {
        format.mockRestore();
      }
    },
  );

  it('keeps leap days, mixed date lists and weekday alternatives reachable', () => {
    const from = Date.UTC(2026, 1, 1);
    expect(nextRun('0 9 29 2 *', from, 'UTC')).toBe(Date.UTC(2028, 1, 29, 9));
    expect(nextRun('0 9 31 2,3 *', from, 'UTC')).toBe(Date.UTC(2026, 2, 31, 9));
    expect(nextRun('0 9 28,31 2 *', from, 'UTC')).toBe(Date.UTC(2026, 1, 28, 9));
    expect(nextRun('0 9 31 2 1', from, 'UTC')).toBe(Date.UTC(2026, 1, 2, 9));
  });

  it('Feb 27 14:30 UTC — from 2026-02-28 → 2027-02-27 14:30 UTC', () => {
    const from = Date.UTC(2026, 1, 28, 0, 0, 0);
    const next = nextRun('30 14 27 2 *', from, 'UTC');
    expect(next).toBe(Date.UTC(2027, 1, 27, 14, 30, 0));
  });

  it('every 30 minutes — from 14:45 wraps to 15:00 (regression: not 16:00)', () => {
    const from = Date.UTC(2026, 0, 1, 14, 45, 0);
    const next = nextRun('*/30 * * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 15, 0, 0));
  });

  it('every 30 minutes Asia/Shanghai — from 14:45 local wraps to 15:00 local', () => {
    const from = Date.UTC(2026, 0, 1, 6, 45, 0);
    const next = nextRun('*/30 * * * *', from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 0, 1, 7, 0, 0));
  });

  it('Hourly mode (every 2h): restart at 14:45 → 16:00', () => {
    const from = Date.UTC(2026, 0, 1, 14, 45, 0);
    const next = nextRun('0 */2 * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 1, 16, 0, 0));
  });

  it('Hourly mode (every 3h): restart at 14:45 → 15:00', () => {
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
    const from = Date.UTC(2026, 0, 1, 9, 0, 0);
    const next = nextRun('0 9 * * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 2, 9, 0, 0));
  });

  it('Weekdays 09:00 — restart Friday 14:45 → Monday 09:00', () => {
    const from = Date.UTC(2026, 0, 2, 14, 45, 0);
    const next = nextRun('0 9 * * 1-5', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 5, 9, 0, 0));
  });

  it('Weekdays 09:00 — restart Saturday 03:00 → Monday 09:00', () => {
    const from = Date.UTC(2026, 0, 3, 3, 0, 0);
    const next = nextRun('0 9 * * 1-5', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 0, 5, 9, 0, 0));
  });

  it('Weekly Mon 09:00 — restart Monday 09:30 → next Monday 09:00', () => {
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
    const from = Date.UTC(2026, 1, 1, 0, 0, 0);
    const next = nextRun('0 9 31 * *', from, 'UTC');
    expect(next).toBe(Date.UTC(2026, 2, 31, 9, 0, 0));
  });

  it('crosses DST start in America/New_York (2026-03-08)', () => {
    const from = Date.UTC(2026, 2, 7, 17, 0, 1);
    const next = nextRun('0 12 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 2, 8, 16, 0, 0));
  });

  it('crosses DST end in America/New_York (2026-11-01)', () => {
    const from = Date.UTC(2026, 9, 31, 16, 0, 1);
    const next = nextRun('0 12 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 10, 1, 17, 0, 0));
  });

  it('DST fall-back overlap: from inside the repeated hour never yields a past instant', () => {
    const from = Date.UTC(2026, 10, 1, 6, 31, 30);
    const next = nextRun('45 1 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 10, 1, 6, 45, 0));
    expect(next).toBeGreaterThan(from);
  });

  it('DST fall-back overlap: minute-wrap branch also stays in the future', () => {
    const from = Date.UTC(2026, 10, 1, 6, 31, 30);
    const next = nextRun('10 1 * * *', from, 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 10, 2, 6, 10, 0));
    expect(next).toBeGreaterThan(from);
  });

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
    const from = Date.UTC(2026, 9, 3, 15, 29, 0);
    const next = nextRun('0 * * * *', from, 'Australia/Lord_Howe');
    expect(next).toBe(Date.UTC(2026, 9, 3, 16, 0, 0));
    expect(next).toBeGreaterThan(from);
  });

  it('DST fall-back overlap: ambiguous wall time resolves to the later occurrence', () => {
    expect(fromWallClock(2026, 11, 1, 1, 0, 'America/New_York'))
      .toBe(Date.UTC(2026, 10, 1, 6, 0, 0));
    expect(fromWallClock(2026, 4, 5, 2, 30, 'Australia/Sydney'))
      .toBe(Date.UTC(2026, 3, 4, 16, 30, 0));
  });

  it('DST spring-forward gap: nonexistent wall time clamps past the transition', () => {
    expect(fromWallClock(2026, 3, 8, 2, 30, 'America/New_York'))
      .toBe(Date.UTC(2026, 2, 8, 7, 30, 0));
    expect(fromWallClock(2026, 10, 4, 2, 30, 'Australia/Sydney'))
      .toBe(Date.UTC(2026, 9, 3, 16, 30, 0));
  });

  it('DST spring-forward gap: hourly cron terminates instead of exhausting the iteration limit', () => {
    const next = nextRun('0 2 * * *', Date.UTC(2026, 2, 8, 5, 0, 0), 'America/New_York');
    expect(next).toBe(Date.UTC(2026, 2, 9, 6, 0, 0));
    const nextHalf = nextRun('30 2 * * *', Date.UTC(2026, 2, 8, 4, 0, 0), 'America/New_York');
    expect(nextHalf).toBe(Date.UTC(2026, 2, 9, 6, 30, 0));
  });

  it('DST 切换附近不跳过合法槽位，也不在重复段第一遍提前触发', () => {
    const cases = [
      ['*/5 1 * * *', 'Europe/London', '2026-10-25T00:37:36Z', '2026-10-25T01:00:00Z'],
      ['15,45 3 * * *', 'Pacific/Chatham', '2026-04-04T13:29:16Z', '2026-04-04T14:30:00Z'],
      ['0-10 * * * *', 'Pacific/Chatham', '2026-09-26T13:59:59Z', '2026-09-26T14:15:00Z'],
      ['45 3 * * *', 'Pacific/Chatham', '2026-09-26T13:30:00Z', '2026-09-26T14:00:00Z'],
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
      { seed: Number(process.env.INVARIANT_SEED ?? 0x4c10), numRuns: Number(process.env.INVARIANT_RUNS ?? 120) },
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

const PROP_TZS = [
  'UTC',
  'America/New_York',
  'Europe/London',
  'Australia/Sydney',
  'Australia/Lord_Howe',
  'America/St_Johns',
  'Asia/Kolkata',
  'Asia/Kathmandu',
] as const;

const refFormatters = new Map<string, Intl.DateTimeFormat>();
function refWall(epochMs: number, tz: string) {
  let f = refFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    refFormatters.set(tz, f);
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(epochMs)) out[p.type] = p.value;
  return {
    y: Number(out.year),
    mo: Number(out.month),
    d: Number(out.day),
    h: Number(out.hour) % 24,
    mi: Number(out.minute),
    dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(out.weekday),
  };
}

type RefWall = ReturnType<typeof refWall>;

function refDayMatches(c: ReturnType<typeof parseCron>, w: RefWall): boolean {
  const dom = c.dayOfMonth.includes(w.d);
  const dow = c.dayOfWeek.includes(w.dow);
  if (c.domRestricted && c.dowRestricted) return dom || dow;
  if (c.domRestricted) return dom;
  if (c.dowRestricted) return dow;
  return true;
}

function refHourMatches(c: ReturnType<typeof parseCron>, w: RefWall): boolean {
  return c.month.includes(w.mo) && refDayMatches(c, w) && c.hour.includes(w.h);
}

function refFirstMatch(expr: string, from: number, tz: string, limitMs: number): number | null {
  const c = parseCron(expr);
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  const end = from + limitMs;
  const overlaps = TRANSITIONS.filter((transition) => transition.tz === tz && transition.overlapMs > 0);
  while (t <= end) {
    const w = refWall(t, tz);
    if (!refHourMatches(c, w)) {
      t = Math.floor(t / 900_000) * 900_000 + 900_000;
      continue;
    }
    if (c.minute.includes(w.mi) && !overlaps.some(({ at, overlapMs }) => t >= at - overlapMs && t < at)) return t;
    t += 60_000;
  }
  return null;
}

function dstTransitions(tz: string, startMs: number, endMs: number) {
  const offset = (t: number) => {
    const w = refWall(t, tz);
    return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - Math.floor(t / 60_000) * 60_000;
  };
  const out: Array<{ tz: string; at: number; overlapMs: number }> = [];
  const DAY = 86_400_000;
  for (let t = startMs; t < endMs; t += DAY) {
    if (offset(t) === offset(t + DAY)) continue;
    let lo = t;
    let hi = t + DAY;
    while (hi - lo > 60_000) {
      const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000;
      if (offset(mid) === offset(lo)) lo = mid;
      else hi = mid;
    }
    out.push({ tz, at: hi, overlapMs: Math.max(0, offset(lo) - offset(hi)) });
  }
  return out;
}

const TRANSITIONS = PROP_TZS.flatMap((tz) =>
  dstTransitions(tz, Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1)),
);

const fieldValue = (min: number, max: number) => fc.integer({ min, max }).map(String);
function cronFieldArb(min: number, max: number): fc.Arbitrary<string> {
  return fc.oneof(
    fc.constant('*'),
    fieldValue(min, max),
    fc.integer({ min: 2, max: Math.max(2, Math.floor((max - min + 1) / 2)) }).map((s) => `*/${s}`),
    fc.uniqueArray(fc.integer({ min, max }), { minLength: 2, maxLength: 4 }).map((xs) => xs.join(',')),
    fc
      .tuple(fc.integer({ min, max }), fc.integer({ min, max }), fc.integer({ min: 1, max: 7 }))
      .map(([a, b, s]) => `${Math.min(a, b)}-${Math.max(a, b)}${s > 1 ? `/${s}` : ''}`),
  );
}

const denseCronArb = fc
  .tuple(
    cronFieldArb(0, 59),
    cronFieldArb(0, 23),
    fc.oneof({ weight: 3, arbitrary: fc.constant('*') }, { weight: 1, arbitrary: fieldValue(1, 28) }),
    fc.oneof({ weight: 3, arbitrary: fc.constant('*') }, { weight: 1, arbitrary: cronFieldArb(0, 7) }),
  )
  .map(([mi, h, dom, dow]) => `${mi} ${h} ${dom} * ${dow}`);

const tzAndFromArb = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom(...TRANSITIONS), fc.integer({ min: -30 * 3_600_000, max: 30 * 3_600_000 }))
      .map(([tr, delta]) => ({ tz: tr.tz, from: tr.at + delta })),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom(...PROP_TZS), fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2026, 11, 31) }))
      .map(([tz, from]) => ({ tz, from })),
  },
);

describe('properties from fix history (cron engine)', () => {
  it('finds DST transitions for the property generators', () => {
    for (const tz of ['America/New_York', 'Europe/London', 'Australia/Sydney', 'Australia/Lord_Howe', 'America/St_Johns']) {
      expect(TRANSITIONS.filter((t) => t.tz === tz)).toHaveLength(2);
    }
  });

  it('nextRun returns the first matching instant after from, excluding the first pass of repeated minutes', () => {
    fc.assert(
      fc.property(denseCronArb, tzAndFromArb, (expr, { tz, from }) => {
        const next = nextRun(expr, from, tz);
        expect(next).toBeGreaterThan(from);
        expect(next % 60_000).toBe(0);
        const c = parseCron(expr);
        const w = refWall(next, tz);
        expect(refHourMatches(c, w) && c.minute.includes(w.mi)).toBe(true);
        const ref = refFirstMatch(expr, from, tz, 40 * 86_400_000);
        expect(next).toBe(ref);
      }),
      {
        seed: 0x5c4ed,
        numRuns: 400,
        examples: [['*/5 1 * * *', { tz: 'Europe/London', from: Date.UTC(2026, 9, 25, 0, 37, 36) }]],
      },
    );
  });

  it('nextRun is strictly increasing when iterated and monotone in `from`', () => {
    fc.assert(
      fc.property(
        denseCronArb,
        tzAndFromArb,
        fc.integer({ min: 0, max: 6 * 3_600_000 }),
        (expr, { tz, from }, gap) => {
          let cur = from;
          for (let i = 0; i < 6; i++) {
            const next = nextRun(expr, cur, tz);
            expect(next).toBeGreaterThan(cur);
            cur = next;
          }
          expect(nextRun(expr, from + gap, tz)).toBeGreaterThanOrEqual(nextRun(expr, from, tz));
        },
      ),
      { seed: 0x6561, numRuns: 150 },
    );
  });

  it('parseCron accepts exactly the reference grammar and expands to the reference sets', () => {
    const ranges = [
      [0, 59],
      [0, 23],
      [1, 31],
      [1, 12],
      [0, 7],
    ] as const;
    const refField = (token: string, min: number, max: number, dow: boolean): number[] | null => {
      const out = new Set<number>();
      for (const item of token.split(',')) {
        const m = /^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/.exec(item);
        if (!m) return null;
        const step = m[2] === undefined ? 1 : Number(m[2]);
        if (step < 1) return null;
        let lo: number;
        let hi: number;
        if (m[1] === '*') [lo, hi] = [min, dow ? 6 : max];
        else if (m[1].includes('-')) [lo, hi] = m[1].split('-').map(Number) as [number, number];
        else [lo, hi] = [Number(m[1]), m[2] === undefined ? Number(m[1]) : max];
        if (lo > hi || lo < min || hi > max) return null;
        for (let v = lo; v <= hi; v += step) out.add(dow && v === 7 ? 0 : v);
      }
      return [...out].sort((a, b) => a - b);
    };
    const tokenArb = fc
      .array(fc.constantFrom('0', '1', '2', '5', '7', '9', '12', '23', '31', '59', '60', '*', '-', '/', ',', '.', 'e', 'x', '+', ' '), {
        minLength: 1,
        maxLength: 5,
      })
      .map((xs) => xs.join(''));
    const exprArb = fc.oneof(
      fc.tuple(tokenArb, tokenArb, tokenArb, tokenArb, tokenArb).map((fs) => fs.join(' ')),
      fc.string({ maxLength: 24 }),
    );
    fc.assert(
      fc.property(exprArb, (expr) => {
        const parts = expr.trim().split(/\s+/);
        const expected =
          parts.length === 5
            ? parts.map((p, i) => refField(p, ranges[i][0], ranges[i][1], i === 4))
            : null;
        const ok = expected !== null && expected.every((f) => f !== null);
        let parsed: ReturnType<typeof parseCron> | null = null;
        try {
          parsed = parseCron(expr);
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).constructor).toBe(Error);
        }
        expect(parsed !== null).toBe(ok);
        if (parsed && expected) {
          expect([parsed.minute, parsed.hour, parsed.dayOfMonth, parsed.month, parsed.dayOfWeek]).toEqual(expected);
        }
      }),
      { seed: 0x2122, numRuns: 3000 },
    );
  });
});
