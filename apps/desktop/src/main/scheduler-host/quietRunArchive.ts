import type { FireContext, ScheduleRunner } from '@cindy/maker-scheduler';

function isQueueInterruptedError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === 'ScheduleQueueInterruptedError' ||
    error.constructor?.name === 'ScheduleQueueInterruptedError'
  );
}

export interface QuietRunArchiveDeps {
  targetStatus(sessionId: string): Promise<string | null>;
  targetArchivedAt?(sessionId: string): Promise<number | null>;
  isRunSilenced(runId: string): boolean;
  isRunQuietFailure?(runId: string): boolean;
  archiveIfUntouched(sessionId: string, sinceMs: number, archivedAt?: number | null): Promise<void>;
  deleteUnusedIfUntouched?(sessionId: string, sinceMs: number): Promise<void>;
  warn(message: string, meta: Record<string, unknown>): void;
}

export function withQuietRunArchive(runner: ScheduleRunner, deps: QuietRunArchiveDeps): ScheduleRunner {
  return {
    fire: async (schedule, ctx) => {
      const target = ctx.resumeSessionId ? undefined : schedule.targetSessionId;
      const isPerRound = !schedule.targetSessionId && !schedule.persistentSession && !ctx.resumeSessionId;
      let wasArchived = target
        ? (await deps.targetStatus(target).catch(() => null)) === 'archived'
        : false;
      let priorArchivedAt = target && wasArchived && deps.targetArchivedAt
        ? await deps.targetArchivedAt(target).catch(() => null)
        : null;
      const onTargetRestoredFromArchive = (sessionId: string, archivedAt: number | null) => {
        if (sessionId === target && !wasArchived) {
          wasArchived = true;
          priorArchivedAt = archivedAt;
        }
        ctx.onTargetRestoredFromArchive?.(sessionId, archivedAt);
      };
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
        : target
          ? { ...ctx, onTargetRestoredFromArchive }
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
