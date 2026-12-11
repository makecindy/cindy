export interface ScheduledRelaunchSetting {
  hour: number;
  weekdays: number[];
}

export const SCHEDULED_RELAUNCH_WEEKDAY_ORDER: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

export const DEFAULT_SCHEDULED_RELAUNCH: Readonly<ScheduledRelaunchSetting> = Object.freeze({
  hour: 3,
  weekdays: [0, 1, 2, 3, 4, 5, 6],
});

export function parseScheduledRelaunchHour(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23 ? value : null;
}

export function parseScheduledRelaunchWeekdays(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const days = new Set<number>();
  for (const day of value) {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) return null;
    days.add(day);
  }
  return [...days].sort((a, b) => a - b);
}

export function parseScheduledRelaunch(value: unknown): ScheduledRelaunchSetting | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const hour = parseScheduledRelaunchHour(raw.hour);
  const weekdays = parseScheduledRelaunchWeekdays(raw.weekdays);
  return hour === null || weekdays === null ? null : { hour, weekdays };
}

export function formatScheduledRelaunchHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}
