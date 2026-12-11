import type { Schedule } from '@cindy/maker-scheduler';
import { schedulePrTriggers } from '@cindy/maker-scheduler/pr-trigger';
import {
  ALL_PRS_MERGED_FOLLOW_END_PREFIX,
  PR_MERGED_FOLLOW_END_PREFIX,
} from '@cindy/maker-shared/schedule-model';

export const PR_FOLLOW_END_GRACE_MS = 2 * 60 * 60_000;

export interface PrFollowEndDeps {
  readPrMergedAt(url: string): Promise<number | null>;
  hasSuccessfulRunSince(scheduleId: string, since: number): Promise<boolean>;
  get(id: string): Promise<Schedule | null>;
  expire(id: string, expireAt: number, expected: Schedule): Promise<Schedule | null>;
  now?: () => number;
}

export async function endMergedPrFollow(schedule: Schedule, deps: PrFollowEndDeps): Promise<string | null> {
  if (!schedule.recurring || schedule.manual) return null;
  const triggers = schedulePrTriggers(schedule);
  const urls = triggers.map((rule) => rule.url);
  if (!urls.length) return null;
  let mergedAt = 0;
  for (const url of urls) {
    const at = await deps.readPrMergedAt(url);
    if (at === null) return null;
    mergedAt = Math.max(mergedAt, at);
  }
  if (schedule.createdAt >= mergedAt) return null;
  const now = (deps.now ?? Date.now)();
  if (now - mergedAt < PR_FOLLOW_END_GRACE_MS && !(await deps.hasSuccessfulRunSince(schedule.id, mergedAt))) return null;

  const current = await deps.get(schedule.id);
  if (!current || current.status !== 'active' || !current.recurring || current.manual ||
      current.createdAt !== schedule.createdAt ||
      current.preRunHook?.command !== schedule.preRunHook?.command ||
      JSON.stringify(schedulePrTriggers(current)) !== JSON.stringify(triggers)) return null;
  if (current.expireAt === undefined || current.expireAt > now) {
    if (!await deps.expire(schedule.id, now, current)) return null;
  }
  return urls.length === 1
    ? `${PR_MERGED_FOLLOW_END_PREFIX}${urls[0]}`
    : `${ALL_PRS_MERGED_FOLLOW_END_PREFIX}${urls.join(' ')}`;
}
