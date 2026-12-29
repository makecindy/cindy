import type { TFunction } from 'i18next';
import { SUPPORTED_INTERVAL_MINUTES } from '@cindy/maker-shared';

export { SUPPORTED_INTERVAL_MINUTES } from '@cindy/maker-shared';

export type CodexScheduleMode =
  | 'minute'
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'weekdays'
  | 'weekends'
  | 'monthly'
  | 'interval'
  | 'intervalMinutes'
  | 'custom';

export interface CodexScheduleConfig {
  mode: CodexScheduleMode;
  hour: number;
  minute: number;
  weekday: number;
  monthDay: number;
  intervalHours: number;
  intervalMinutes: number;
  customCron: string;
}

export const SCHEDULE_MODE_LABELS: Record<CodexScheduleMode, string> = {
  minute: 'Every minute',
  hourly: 'Hourly',
  daily: 'Daily',
  weekly: 'Weekly',
  weekdays: 'Weekdays',
  weekends: 'Weekends',
  monthly: 'Monthly',
  interval: 'Interval',
  intervalMinutes: 'Every N minutes',
  custom: 'Custom',
};

export const WEEKDAY_LABELS: Record<number, string> = {
  0: 'Sunday',
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
  6: 'Saturday',
};

export const DEFAULT_CONFIG: CodexScheduleConfig = {
  mode: 'daily',
  hour: 9,
  minute: 0,
  weekday: 1,
  monthDay: 1,
  intervalHours: 2,
  intervalMinutes: 5,
  customCron: '0 9 * * *',
};

export function isSupportedIntervalMinutes(value: number): boolean {
  return (SUPPORTED_INTERVAL_MINUTES as readonly number[]).includes(value);
}

export function resolveIntervalMinutesPresetValue(
  config: Pick<CodexScheduleConfig, 'mode' | 'intervalMinutes'>,
): number {
  return config.mode === 'intervalMinutes' && isSupportedIntervalMinutes(config.intervalMinutes)
    ? config.intervalMinutes
    : 5;
}

const NUM = /^\d+$/;

export function configToCron(c: CodexScheduleConfig): string {
  switch (c.mode) {
    case 'minute':
      return '* * * * *';
    case 'hourly':
      return '0 * * * *';
    case 'daily':
      return `${c.minute} ${c.hour} * * *`;
    case 'weekly':
      return `${c.minute} ${c.hour} * * ${c.weekday}`;
    case 'weekdays':
      return `${c.minute} ${c.hour} * * 1-5`;
    case 'weekends':
      return `${c.minute} ${c.hour} * * 0,6`;
    case 'monthly':
      return `${c.minute} ${c.hour} ${c.monthDay} * *`;
    case 'interval':
      return `0 */${c.intervalHours} * * *`;
    case 'intervalMinutes':
      return c.intervalMinutes <= 1 ? '* * * * *' : `*/${c.intervalMinutes} * * * *`;
    case 'custom':
      return c.customCron.trim();
  }
}

export function cronToConfig(expr: string): CodexScheduleConfig {
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return { ...DEFAULT_CONFIG, mode: 'custom', customCron: trimmed };
  const [mm, hh, dom, mon, dow] = parts;

  if (trimmed === '* * * * *') {
    return { ...DEFAULT_CONFIG, mode: 'intervalMinutes', intervalMinutes: 1, customCron: trimmed };
  }
  if (trimmed === '0 * * * *') {
    return { ...DEFAULT_CONFIG, mode: 'hourly', customCron: trimmed };
  }
  const intervalMinMatch = /^\*\/(\d+) \* \* \* \*$/.exec(trimmed);
  if (intervalMinMatch) {
    return {
      ...DEFAULT_CONFIG,
      mode: 'intervalMinutes',
      intervalMinutes: clampIntervalMinutes(Number(intervalMinMatch[1])),
      customCron: trimmed,
    };
  }

  const isDayWildcard = dom === '*' && mon === '*';
  if (isDayWildcard && dow === '*' && NUM.test(mm) && NUM.test(hh)) {
    return {
      ...DEFAULT_CONFIG,
      mode: 'daily',
      hour: clampHour(Number(hh)),
      minute: clampMinute(Number(mm)),
      customCron: trimmed,
    };
  }
  if (isDayWildcard && dow === '1-5' && NUM.test(mm) && NUM.test(hh)) {
    return {
      ...DEFAULT_CONFIG,
      mode: 'weekdays',
      hour: clampHour(Number(hh)),
      minute: clampMinute(Number(mm)),
      customCron: trimmed,
    };
  }
  if (isDayWildcard && (dow === '0,6' || dow === '6,0') && NUM.test(mm) && NUM.test(hh)) {
    return {
      ...DEFAULT_CONFIG,
      mode: 'weekends',
      hour: clampHour(Number(hh)),
      minute: clampMinute(Number(mm)),
      customCron: trimmed,
    };
  }
  if (isDayWildcard && /^[0-6]$/.test(dow) && NUM.test(mm) && NUM.test(hh)) {
    return {
      ...DEFAULT_CONFIG,
      mode: 'weekly',
      hour: clampHour(Number(hh)),
      minute: clampMinute(Number(mm)),
      weekday: Number(dow),
      customCron: trimmed,
    };
  }
  if (mon === '*' && dow === '*' && NUM.test(mm) && NUM.test(hh) && NUM.test(dom)) {
    return {
      ...DEFAULT_CONFIG,
      mode: 'monthly',
      hour: clampHour(Number(hh)),
      minute: clampMinute(Number(mm)),
      monthDay: clampMonthDay(Number(dom)),
      customCron: trimmed,
    };
  }
  const intervalMatch = /^0 \*\/(\d+) \* \* \*$/.exec(trimmed);
  if (intervalMatch) {
    return {
      ...DEFAULT_CONFIG,
      mode: 'interval',
      intervalHours: Math.max(1, Math.min(23, Number(intervalMatch[1]))),
      customCron: trimmed,
    };
  }

  return { ...DEFAULT_CONFIG, mode: 'custom', customCron: trimmed };
}

function clampHour(n: number): number {
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.min(23, Math.floor(n)));
}

function clampMinute(n: number): number {
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.min(59, Math.floor(n)));
}

function clampMonthDay(n: number): number {
  if (Number.isNaN(n)) return 1;
  return Math.max(1, Math.min(31, Math.floor(n)));
}

function clampIntervalMinutes(n: number): number {
  if (Number.isNaN(n)) return 5;
  return Math.max(1, Math.min(59, Math.floor(n)));
}

function cronExprToExactMinuteIntervalMs(expr: string): number | undefined {
  const match = /^\*\/(\d+) \* \* \* \*$/.exec(expr.trim());
  if (!match) return undefined;
  const minutes = Number(match[1]);
  return minutes >= 1 && minutes <= 59 ? minutes * 60_000 : undefined;
}

export function cronExprToIntervalMs(expr: string): number | undefined {
  const trimmed = expr.trim();
  if (trimmed === '* * * * *') return 60_000;
  if (trimmed === '0 * * * *') return 60 * 60_000;
  const minMatch = /^\*\/(\d+) \* \* \* \*$/.exec(trimmed);
  if (minMatch) {
    const n = Number(minMatch[1]);
    if (isSupportedIntervalMinutes(n)) return n * 60_000;
    return undefined;
  }
  const hourMatch = /^0 \*\/(\d+) \* \* \*$/.exec(trimmed);
  if (hourMatch) {
    const n = Number(hourMatch[1]);
    if (n >= 1 && n <= 23) return n * 60 * 60_000;
    return undefined;
  }
  return undefined;
}

export function intervalMsToCronExpr(intervalMs: number): string | undefined {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return undefined;
  if (intervalMs % (60 * 60_000) === 0) {
    const hours = intervalMs / (60 * 60_000);
    if (hours >= 1 && hours <= 23) return hours === 1 ? '0 * * * *' : `0 */${hours} * * *`;
  }
  if (intervalMs % 60_000 === 0) {
    const minutes = intervalMs / 60_000;
    if (isSupportedIntervalMinutes(minutes)) return minutes === 1 ? '* * * * *' : `*/${minutes} * * * *`;
  }
  return undefined;
}

export type ScheduleTimingPresentation =
  | { kind: 'cron'; displayCronExpr: string }
  | { kind: 'intervalPreset'; displayCronExpr: string }
  | { kind: 'intervalExact' };

export function resolveScheduleTimingPresentation(
  cronExpr: string,
  intervalMs: number | undefined,
): ScheduleTimingPresentation {
  if (intervalMs === undefined) return { kind: 'cron', displayCronExpr: cronExpr };
  const displayCronExpr = intervalMsToCronExpr(intervalMs);
  return displayCronExpr
    ? { kind: 'intervalPreset', displayCronExpr }
    : { kind: 'intervalExact' };
}

export const DEFAULT_SCHEDULE_INTERVAL_MS = 5 * 60_000;

export function switchScheduleTimingMode(
  cronExpr: string,
  intervalMs: number | undefined,
  nextMode: 'cron' | 'interval',
): { cronExpr: string; intervalMs?: number } {
  if (nextMode === 'interval') {
    const nextIntervalMs = cronExprToIntervalMs(cronExpr)
      ?? cronExprToExactMinuteIntervalMs(cronExpr)
      ?? intervalMs
      ?? DEFAULT_SCHEDULE_INTERVAL_MS;
    return {
      cronExpr: intervalMsToCronExpr(nextIntervalMs) ?? (cronExpr.trim() || '*/5 * * * *'),
      intervalMs: nextIntervalMs,
    };
  }
  const currentIntervalMs = intervalMs ?? DEFAULT_SCHEDULE_INTERVAL_MS;
  const minutes = currentIntervalMs / 60_000;
  const legacyMinuteCron = Number.isInteger(minutes) && minutes >= 1 && minutes <= 59
    ? (minutes === 1 ? '* * * * *' : `*/${minutes} * * * *`)
    : undefined;
  return {
    cronExpr: intervalMsToCronExpr(currentIntervalMs) ?? legacyMinuteCron ?? cronExpr,
    intervalMs: undefined,
  };
}

export function summarizeCron(expr: string, translate?: TFunction): string {
  const displayExpr = expr.trim().replace(/^(?<prefix>\d+\s+\d+\s+\*\s+\*\s+)1,2,3,4,5$/, '$<prefix>1-5');
  return summarizeConfig(cronToConfig(displayExpr), translate);
}

export function summarizeConfig(c: CodexScheduleConfig, translate?: TFunction): string {
  const time = `${pad(c.hour)}:${pad(c.minute)}`;
  const text = (key: string, fallback: string, values?: Record<string, string | number>) =>
    translate?.(key, { defaultValue: fallback, ...values }) ?? fallback;
  switch (c.mode) {
    case 'minute':
      return text('scheduler.chips.schedulePreview.everyMinute', 'Every minute');
    case 'hourly':
      return text('scheduler.presentation.summary.hourly', 'Hourly');
    case 'daily':
      return text('scheduler.presentation.summary.daily', `Daily at ${time}`, { time });
    case 'weekly':
      return text('scheduler.presentation.summary.weekly', `${WEEKDAY_LABELS[c.weekday]} at ${time}`, {
        weekday: text(`scheduler.presentation.weekday.full.${c.weekday}`, WEEKDAY_LABELS[c.weekday]),
        time,
      });
    case 'weekdays':
      return text('scheduler.presentation.summary.weekdays', `Weekdays at ${time}`, { time });
    case 'weekends':
      return text('scheduler.presentation.summary.weekends', `Weekends at ${time}`, { time });
    case 'monthly':
      return text('scheduler.presentation.summary.monthly', `Monthly on day ${c.monthDay} at ${time}`, {
        day: c.monthDay,
        time,
      });
    case 'interval':
      return text('scheduler.chips.schedulePreview.everyHours', `Every ${c.intervalHours} hours`, {
        count: c.intervalHours,
      });
    case 'intervalMinutes':
      return c.intervalMinutes === 1
        ? text('scheduler.chips.schedulePreview.everyMinute', 'Every minute')
        : text('scheduler.chips.schedulePreview.everyMinutes', `Every ${c.intervalMinutes} minutes`, {
            count: c.intervalMinutes,
          });
    case 'custom':
      return c.customCron || text('scheduler.presentation.summary.custom', 'Custom');
  }
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatIntervalDuration(intervalMs: number, locale: string): string {
  const units: ReadonlyArray<{ factor: number; unit: string }> = [
    { factor: 24 * 60 * 60_000, unit: 'day' },
    { factor: 60 * 60_000, unit: 'hour' },
    { factor: 60_000, unit: 'minute' },
    { factor: 1_000, unit: 'second' },
    { factor: 1, unit: 'millisecond' },
  ];
  const selected = units.find(({ factor }) => intervalMs % factor === 0) ?? units[units.length - 1];
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: selected.unit,
    unitDisplay: 'long',
  }).format(intervalMs / selected.factor);
}
