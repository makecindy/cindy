import { wallClock, fromWallClock, nextRun } from './cron.js';

export interface MonthlyPreset {
  minute: number;
  hour: number;
  day: number;
}

const NUM = /^\d+$/;

export function tryParseMonthlyPreset(expr: string): MonthlyPreset | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [mm, hh, dom, mon, dow] = parts;
  if (mon !== '*' || dow !== '*') return null;
  if (!NUM.test(mm) || !NUM.test(hh) || !NUM.test(dom)) return null;
  const minute = Number(mm);
  const hour = Number(hh);
  const day = Number(dom);
  if (minute < 0 || minute > 59) return null;
  if (hour < 0 || hour > 23) return null;
  if (day < 1 || day > 31) return null;
  return { minute, hour, day };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function nextMonthlyFire(preset: MonthlyPreset, fromMs: number, tz: string): number {
  const startMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const w = wallClock(startMs, tz);
  let y = w.y;
  let m = w.mo;

  for (let i = 0; i < 13; i++) {
    const actualDay = Math.min(preset.day, daysInMonth(y, m));
    const candidate = fromWallClock(y, m, actualDay, preset.hour, preset.minute, tz);
    if (candidate >= startMs) return candidate;
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  throw new Error(
    `nextMonthlyFire: no candidate within 13 months for day=${preset.day} from ${new Date(fromMs).toISOString()} in ${tz}`,
  );
}

export function nextCronOrMonthlyFire(expr: string, fromMs: number, tz: string): number {
  const preset = tryParseMonthlyPreset(expr);
  if (preset) return nextMonthlyFire(preset, fromMs, tz);
  return nextRun(expr, fromMs, tz);
}
