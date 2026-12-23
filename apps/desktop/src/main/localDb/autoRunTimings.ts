import { and, eq, isNotNull } from 'drizzle-orm';
import type { AutoRunTiming } from '@cindy/maker-shared/live-task-priority';
import type { DbClient } from './client/DbClient.js';
import { schedules } from './schema.js';

export async function queryAutoRunTimings(
  db: DbClient['drizzle'],
  sessionId?: string,
): Promise<Map<string, AutoRunTiming[]>> {
  const rows = await db
    .select({ targetSessionId: schedules.targetSessionId, nextFireAt: schedules.nextFireAt })
    .from(schedules)
    .where(and(
      eq(schedules.status, 'active'),
      eq(schedules.manual, false),
      sessionId ? eq(schedules.targetSessionId, sessionId) : isNotNull(schedules.targetSessionId),
    ));
  const timings = new Map<string, AutoRunTiming[]>();
  for (const { targetSessionId, nextFireAt } of rows) {
    if (!targetSessionId) continue;
    timings.set(targetSessionId, [...(timings.get(targetSessionId) ?? []), { nextFireAt }]);
  }
  return timings;
}
