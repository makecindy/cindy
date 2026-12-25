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

  it('day=31 from mid-Jan → fires this month (1/31)', () => {
    const from = Date.UTC(2026, 0, 15, 4, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
    expect(next).toBe(Date.UTC(2026, 0, 31, 1, 0));
  });

  it('day=31 from 1/31 09:00 sharp → next is 2/28 (clamp, non-leap year 2026)', () => {
    const from = Date.UTC(2026, 0, 31, 1, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 31 }, from, 'Asia/Shanghai');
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
    const from = Date.UTC(2026, 0, 1, 1, 0);
    const next = nextMonthlyFire({ minute: 0, hour: 9, day: 1 }, from, 'Asia/Shanghai');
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
    expect(result).toBe(Date.UTC(2026, 1, 28, 1, 0));
  });

  it('falls back to standard cron for non-preset shapes', () => {
    const from = Date.UTC(2026, 0, 15, 4, 0);
    const result = nextCronOrMonthlyFire('0 9 * * *', from, 'Asia/Shanghai');
    expect(result).toBe(Date.UTC(2026, 0, 16, 1, 0));
  });

  it('falls back to standard cron for custom DOM lists (no clamp)', () => {
    const from = Date.UTC(2026, 1, 15, 4, 0);
    const result = nextCronOrMonthlyFire('0 9 1,31 * *', from, 'Asia/Shanghai');
    expect(result).toBe(Date.UTC(2026, 2, 1, 1, 0));
  });

  it('monthly preset in the DST fall-back overlap does not skip the month', () => {
    const from = Date.UTC(2026, 10, 1, 6, 31, 0);
    const result = nextCronOrMonthlyFire('45 1 1 * *', from, 'America/New_York');
    expect(result).toBe(Date.UTC(2026, 10, 1, 6, 45, 0));
  });
});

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
          expect(nextCronOrMonthlyFire(`${p.minute} ${p.hour} ${p.day} * *`, from, tz)).toBe(next);
          const [y, mo, d] = mcWall(next, tz);
          expect(d).toBe(Math.min(p.day, dim(y, mo)));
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
