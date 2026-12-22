export type ModelTimeOfUseSchedule = 'deepseek-official';

export type DeepSeekPricingPeriod = 'peak' | 'off-peak';

export const DEEPSEEK_TIME_OF_USE_SCHEDULE: ModelTimeOfUseSchedule = 'deepseek-official';

const BEIJING_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;

const CHINA_STATUTORY_HOLIDAYS = new Set<string>([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
  '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13', '2027-02-14',
  '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09', '2027-06-10', '2027-06-11',
  '2027-09-15', '2027-09-16', '2027-09-17',
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
]);

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function isTimeOfUseSchedule(value: unknown): value is ModelTimeOfUseSchedule {
  return value === DEEPSEEK_TIME_OF_USE_SCHEDULE;
}

export function formatBeijingDateKey(timestampMs: number): string | null {
  if (!Number.isFinite(timestampMs)) return null;
  const beijing = new Date(timestampMs + BEIJING_UTC_OFFSET_MS);
  const year = beijing.getUTCFullYear();
  if (!Number.isFinite(year)) return null;
  return `${year}-${pad2(beijing.getUTCMonth() + 1)}-${pad2(beijing.getUTCDate())}`;
}

export function resolveDeepSeekPricingPeriod(timestampMs: number): DeepSeekPricingPeriod | null {
  if (!Number.isFinite(timestampMs)) return null;
  const beijing = new Date(timestampMs + BEIJING_UTC_OFFSET_MS);
  const dayOfWeek = beijing.getUTCDay();
  if (!Number.isFinite(dayOfWeek)) return null;
  if (dayOfWeek === 0 || dayOfWeek === 6) return 'off-peak';
  const dateKey = formatBeijingDateKey(timestampMs);
  if (dateKey && CHINA_STATUTORY_HOLIDAYS.has(dateKey)) return 'off-peak';
  const hour = beijing.getUTCHours();
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18) ? 'peak' : 'off-peak';
}
