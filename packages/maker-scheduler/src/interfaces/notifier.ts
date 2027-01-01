import type { Schedule, ScheduleRun } from '../types.js';

export interface ScheduleNotificationGuard {
  isCurrent(): boolean;
  confirmCurrent(): Promise<boolean>;
}

export interface Notifier {
  notify(schedule: Schedule, run: ScheduleRun, guard?: ScheduleNotificationGuard): Promise<void>;
}
