/**
 * A recurring PR follow-up ends once every PR it follows has merged. The follow-up gets
 * its post-merge round first (the merge wakeup, or any timed round the check lets through);
 * if that round never completes — the task stays busy, or the check keeps skipping — the
 * host ends it after a grace period instead of letting it run against a merged PR forever.
 *
 * Ending reuses the schedule deadline: the timed run sets `expireAt` and reports skipped,
 * and the engine's ordinary replan turns the row `expired` (history kept, nothing deleted).
 */
import type { Schedule } from '@cindy/maker-scheduler';
import { schedulePrTriggers } from '@cindy/maker-scheduler/pr-trigger';

/** Time after a merge for the follow-up's own post-merge round before the host ends it. */
export const PR_FOLLOW_END_GRACE_MS = 2 * 60 * 60_000;

export interface PrFollowEndDeps {
  /** Merge time of the PR/MR, or null while it is open, closed unmerged, or unreadable. */
  readPrMergedAt(url: string): Promise<number | null>;
  hasSuccessfulRunSince(scheduleId: string, since: number): Promise<boolean>;
  get(id: string): Promise<Schedule | null>;
  update(id: string, patch: Partial<Schedule>, expected: Schedule): Promise<Schedule | null>;
  now?: () => number;
}

/** Ends a timed PR follow-up whose PRs have all merged. Returns the run summary when it did. */
export async function endMergedPrFollow(schedule: Schedule, deps: PrFollowEndDeps): Promise<string | null> {
  if (!schedule.recurring || schedule.manual) return null;
  const urls = schedulePrTriggers(schedule).map((rule) => rule.url);
  if (!urls.length) return null;
  let mergedAt = 0;
  for (const url of urls) {
    const at = await deps.readPrMergedAt(url);
    if (at === null) return null;
    mergedAt = Math.max(mergedAt, at);
  }
  // Set up after the merge: the user wants something from a merged PR; leave it alone.
  if (schedule.createdAt >= mergedAt) return null;
  const now = (deps.now ?? Date.now)();
  if (now - mergedAt < PR_FOLLOW_END_GRACE_MS && !(await deps.hasSuccessfulRunSince(schedule.id, mergedAt))) return null;
  for (;;) {
    const current = await deps.get(schedule.id);
    if (!current || current.status !== 'active') return null;
    if (current.expireAt != null && current.expireAt <= now) break;
    if (await deps.update(schedule.id, { expireAt: now }, current)) break;
  }
  return urls.length === 1
    ? `PR merged; follow-up ended: ${urls[0]}`
    : `All followed PRs merged; follow-up ended: ${urls.join(' ')}`;
}
