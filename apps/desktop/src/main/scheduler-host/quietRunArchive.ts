/**
 * A quiet round (skipped by its pre-run check or silenced by the agent) leaves nothing for
 * the user, so it must not leave an open task behind:
 * - a bound target that was archived and only restored for this round goes back to archived;
 * - an automation that creates a new task per round archives that new task;
 * - if a per-round automation defers, aborts or is skipped before dispatching a prompt,
 *   its unused zero-message session is discarded instead of appearing in the inbox.
 * Notified, failed, deferred bound targets and resumed rounds keep their task, and so does
 * any user activity in it meanwhile. Rules: docs/product-rules/archive-pauses-automations.md.
 */
import type { FireContext, ScheduleRunner } from '@cindy/maker-scheduler';

function isQueueInterruptedError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === 'ScheduleQueueInterruptedError' ||
    error.constructor?.name === 'ScheduleQueueInterruptedError'
  );
}

export interface QuietRunArchiveDeps {
  /** Status of the target before the round restores it; null when it cannot be read. */
  targetStatus(sessionId: string): Promise<string | null>;
  /** Explicit archive timestamp captured before the round restores an archived target. */
  targetArchivedAt?(sessionId: string): Promise<number | null>;
  isRunSilenced(runId: string): boolean;
  /** True only for transient precheck failures kept quiet within their grace window. */
  isRunQuietFailure?(runId: string): boolean;
  /** Archive again unless the user touched the task since `sinceMs` (rechecked under the route lock). */
  archiveIfUntouched(sessionId: string, sinceMs: number, archivedAt?: number | null): Promise<void>;
  /** Soft-delete an unused zero-message per-round session if untouched (atomic `unusedOnly` guard). */
  deleteUnusedIfUntouched?(sessionId: string, sinceMs: number): Promise<void>;
  warn(message: string, meta: Record<string, unknown>): void;
}

export function withQuietRunArchive(runner: ScheduleRunner, deps: QuietRunArchiveDeps): ScheduleRunner {
  return {
    ...runner,
    fire: async (schedule, ctx) => {
      const target = ctx.resumeSessionId ? undefined : schedule.targetSessionId;
      const isPerRound = !schedule.targetSessionId && !schedule.persistentSession && !ctx.resumeSessionId;
      const wasArchived = target
        ? (await deps.targetStatus(target).catch(() => null)) === 'archived'
        : false;
      const priorArchivedAt = target && wasArchived && deps.targetArchivedAt
        ? await deps.targetArchivedAt(target).catch(() => null)
        : null;
      let boundSessionId: string | undefined;
      const discardUnused = async (sessionId: string | undefined) => {
        if (!sessionId || !deps.deleteUnusedIfUntouched) return;
        try {
          await deps.deleteUnusedIfUntouched(sessionId, ctx.firedAt);
        } catch (error) {
          deps.warn('[scheduler-host] cleanup unused per-round session failed (non-fatal)', {
            scheduleId: schedule.id,
            runId: ctx.runId,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      const fireCtx: FireContext = isPerRound
        ? {
            ...ctx,
            onSessionBound: async (sessionId: string) => {
              boundSessionId = sessionId;
              await ctx.onSessionBound?.(sessionId);
            },
          }
        : ctx;
      let result;
      try {
        result = await runner.fire(schedule, fireCtx);
      } catch (error) {
        if (!ctx.signal.aborted && target && wasArchived && deps.isRunQuietFailure?.(ctx.runId)) {
          try {
            await deps.archiveIfUntouched(target, ctx.firedAt, priorArchivedAt);
          } catch (archiveError) {
            deps.warn('[scheduler-host] re-archive after quiet precheck failure failed (non-fatal)', {
              scheduleId: schedule.id,
              runId: ctx.runId,
              error: archiveError instanceof Error ? archiveError.message : String(archiveError),
            });
          }
        } else if (ctx.signal.aborted || isQueueInterruptedError(error)) {
          await discardUnused(boundSessionId);
        }
        throw error;
      }
      if (result.deferred || ctx.signal.aborted) {
        // An unbound per-round run deferred or aborted before dispatch leaves no schedule_runs
        // record (or never started a turn); discard its empty session via the atomic unusedOnly
        // guard, skipping `usage-limit-wait` (sessionId belongs to an earlier waiting run) and
        // `profile-held` (shared DB is held by another launcher).
        const unusedPerRoundTask =
          isPerRound &&
          result.deferReason !== 'usage-limit-wait' &&
          result.deferReason !== 'profile-held'
            ? (boundSessionId || result.sessionId || undefined)
            : undefined;
        await discardUnused(unusedPerRoundTask);
        return result;
      }
      if (result.skipped && boundSessionId && result.sessionId === boundSessionId) {
        await discardUnused(boundSessionId);
        return result;
      }
      if (!result.skipped && !deps.isRunSilenced(ctx.runId)) return result;
      // Per-round task: created by this round of an unbound, non-persistent automation.
      const perRoundTask = isPerRound
        ? result.sessionId || undefined
        : undefined;
      const quietTask = target && wasArchived ? target : perRoundTask;
      if (!quietTask) return result;
      try {
        await deps.archiveIfUntouched(quietTask, ctx.firedAt, target && wasArchived ? priorArchivedAt : null);
      } catch (error) {
        deps.warn('[scheduler-host] re-archive after quiet run failed (non-fatal)', {
          scheduleId: schedule.id,
          runId: ctx.runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return result;
    },
  };
}
