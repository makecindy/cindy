import type { Schedule } from '../types.js';
import { nextCronOrMonthlyFire } from './monthlyClamp.js';

export const SCHEDULE_ONCE_MISSED_CODE = 'SCHEDULE_ONCE_MISSED';

export function scheduleOnceMissedError(plannedAt: number): string {
  return `[${SCHEDULE_ONCE_MISSED_CODE}] This one-time run was planned for ${new Date(plannedAt).toISOString()} and did not start in time.`;
}

export function isOnceMissedRun(run: { errorMsg?: string }): boolean {
  return run.errorMsg?.startsWith(`[${SCHEDULE_ONCE_MISSED_CODE}]`) === true;
}

export function onceMissedRunId(scheduleId: string, plannedAt: number): string {
  return `once-missed-${scheduleId}-${plannedAt}`;
}

const TIMING_FIELDS = new Set(['cronExpr', 'timezone', 'recurring', 'manual', 'intervalMs']);

export function isOnceTimingPatch(patch: object): boolean {
  const fields = Object.keys(patch);
  return fields.includes('cronExpr') && fields.every((field) => TIMING_FIELDS.has(field));
}

export function isDatedCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  return parts.length === 5 && /^\d+$/.test(parts[2]!) && /^\d+$/.test(parts[3]!) && parts[4] === '*';
}

const LEGACY_ROLL_FORWARD_ENDED_AT = Date.UTC(2027, 0, 3);

function dateSkippedBefore(schedule: Schedule, next: number): number | undefined {
  const { cronExpr, timezone, createdAt, updatedAt } = schedule;
  if (updatedAt >= LEGACY_ROLL_FORWARD_ENDED_AT) return undefined;
  if (schedule.intervalMs !== undefined || !isDatedCron(cronExpr)) return undefined;
  if (nextCronOrMonthlyFire(cronExpr, next - 1, timezone) !== next) return undefined;
  let slot = nextCronOrMonthlyFire(cronExpr, createdAt, timezone);
  if (slot >= next) return undefined;
  for (;;) {
    const following = nextCronOrMonthlyFire(cronExpr, slot, timezone);
    if (following >= next) break;
    slot = following;
  }
  return updatedAt <= slot || updatedAt - slot < next - updatedAt ? slot : undefined;
}

export function resolveOnceSlot(
  schedule: Schedule,
  now: number,
  graceMs: number,
): { at: number; missed: boolean } | undefined {
  if (schedule.recurring || schedule.manual || schedule.lastFiredAt !== undefined) return undefined;
  const { cronExpr, timezone, intervalMs, nextFireAt, updatedAt } = schedule;
  nextCronOrMonthlyFire(cronExpr, now, timezone);
  const firstAfterEdit = intervalMs !== undefined
    ? updatedAt + intervalMs
    : nextCronOrMonthlyFire(cronExpr, updatedAt, timezone);
  const at = nextFireAt ?? firstAfterEdit;
  if (at > now) {
    const skipped = dateSkippedBefore(schedule, at);
    return skipped === undefined ? { at, missed: false } : { at: skipped, missed: true };
  }
  if (now - at <= graceMs) return { at, missed: false };
  return { at: Math.min(at, firstAfterEdit), missed: true };
}
