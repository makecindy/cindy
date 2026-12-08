export const DEFAULT_SCHEDULED_RELAUNCH_HOUR = 3;

export function parseScheduledRelaunchHour(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23 ? value : null;
}

export function formatScheduledRelaunchHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}
