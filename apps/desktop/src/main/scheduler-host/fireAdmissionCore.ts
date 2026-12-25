import type { FireContext, FireResult, Schedule } from '@cindy/maker-scheduler';

export function canDeferScheduledFire(schedule: Schedule, ctx: FireContext): boolean {
  return ctx.deferToCaller === true ||
    (schedule.recurring === true && schedule.status === 'active' && schedule.manual !== true);
}

export function skippedInvalidatedProjectFire(schedule: Schedule, ctx: FireContext, sessionId: string): FireResult | undefined {
  if (ctx.confirmDispatch && !canDeferScheduledFire(schedule, ctx)) {
    return { sessionId, skipped: true, resultText: 'Skipped: buddy project dispatch authorization changed' };
  }
}
